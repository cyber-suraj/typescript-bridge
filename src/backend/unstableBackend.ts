import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { absolutizePaths } from '../absolutizePaths'
import { adaptConfigJson } from '../adaptConfigJson'
import type { ForeignNode } from '../ast/createForeignAst'
import { createUnstableAst, type UnstableAstModule } from '../ast/unstableAst'
import { type CheckerMethod, type Project, UnavailableError } from '../checker'
import type { CompilerOptions } from '../compilerOptions'
import { configError } from '../configError'
import { configFileFields } from '../configFileFields'
import { createApiHelpers } from '../createApiHelpers'
import { createProgramHelpers } from '../createProgramHelpers'
import type { Diagnostic } from '../diagnostic'
import { createDisposeGuard } from '../disposeGuard'
import { disposeSymbol } from '../disposeSymbol'
import { guardChecker } from '../guardChecker'
import { hasCaseSensitiveFileNames } from '../hasCaseSensitiveFileNames'
import { lazy } from '../lazy'
import { locateDiagnostics } from '../locateDiagnostics'
import { optionsNamedIn, removedOptionCodes } from '../optionsNamedIn'
import { parseConfigText } from '../parseConfigText'
import { type DefaultsMode, markFromConfigFile, prepareConfigJson } from '../prepareConfigJson'
import type {
  DocumentIdentifier,
  JsonConfigFileLocation,
  ParsedCommandLine,
  Program,
  ReadConfigFileResponse,
} from '../program'
import { toFileName } from '../toFileName'
import type { SourceFile } from '../typescript71/dist/ast/ast'
import { unhonoredApproximations } from '../unhonoredApproximations'
import { withoutUndefined } from '../withoutUndefined'
import { createUnstableEnumReader } from './createUnstableEnumReader'
import { createUnstableRawConfigReader } from './createUnstableRawConfigReader'
import { createUnstableSupportProbe } from './createUnstableSupportProbe'
import {
  createUnstableChecker,
  type UnstableChecker,
  type UnstableCheckerModule,
  unstableCheckerCapability,
} from './unstableChecker'

type FileDiagnostics = (file?: string) => readonly Diagnostic[]

type FileChanges = { changed: string[] } | { invalidateAll: true }

/** The members of `typescript/unstable/sync` (TypeScript 7.0) that the unstable backend uses. */
export type UnstableTypeScript = UnstableCheckerModule & {
  API: new (options: {
    cwd: string
    fs: {
      readFile: (fileName: string) => string | undefined
      fileExists: (fileName: string) => boolean | undefined
    }
  }) => {
    parseConfigFile: (file: string) => {
      fileNames: string[]
      options: CompilerOptions & { pathsBasePath?: string }
    }
    updateSnapshot: (params: {
      openProjects?: string[]
      closeProjects?: string[]
      fileChanges?: FileChanges
    }) => {
      getProjects: () => readonly {
        configFileName: string
        compilerOptions: CompilerOptions
        rootFiles: readonly string[]
        program: {
          getSourceFileNames: () => readonly string[]
          getSourceFile: (fileName: string) => (ForeignNode & { text: string }) | undefined
          isSourceFileFromExternalLibrary: (file: ForeignNode) => boolean
          isSourceFileDefaultLibrary: (file: ForeignNode) => boolean
          getSyntacticDiagnostics: FileDiagnostics
          getBindDiagnostics: FileDiagnostics
          getSemanticDiagnostics: FileDiagnostics
          getSuggestionDiagnostics: FileDiagnostics
          getDeclarationDiagnostics: FileDiagnostics
          getProgramDiagnostics: () => readonly Diagnostic[]
          getGlobalDiagnostics: () => readonly Diagnostic[]
          getConfigFileParsingDiagnostics: () => readonly Diagnostic[]
        }
        checker: UnstableChecker
        emitter: {
          printNode: (node: ForeignNode, options: { neverAsciiEscape: boolean }) => string
        }
      }[]
      dispose: () => void
    }
    close: () => void
  }
}

// TypeScript 7 removed these options; their behavior is always on.
const builtIn = { esModuleInterop: true, allowSyntheticDefaultImports: true, alwaysStrict: true }

// Raised for the generated tsconfig itself: TypeScript 7.1 builds the same program
// from root files without a config file and reports neither.
const virtualConfigArtifacts = [
  18002, // The 'files' list in config file is empty.
  18003, // No inputs were found in config file.
]

// The common source directory of '{0}' is '{1}'. The 'rootDir' setting must be explicitly set.
const commonSourceDirectoryDiffers = 5011

// The root value of a '{0}' file must be an object.
const rootNotAnObject = 5092

const circularityError = (chain: readonly string[]) =>
  configError(18000, `Circularity detected while resolving configuration: ${chain.join(' -> ')}`)
const unreadableFileError = (fileName: string) =>
  configError(5083, `Cannot read file '${fileName}'.`)

const withoutLocation = ({
  fileName: _file,
  startPosition: _start,
  endPosition: _end,
  sourceLines: _lines,
  ...diagnostic
}: Diagnostic): Diagnostic => ({ ...diagnostic, pos: -1, end: -1 })

/**
 * The unstable backend: TypeScript 7.0, whose API only builds programs from tsconfig
 * files. `createProgram` writes an in-memory tsconfig that the compiler reads through
 * the API's filesystem callbacks, so nothing is written to disk.
 */
export const createUnstableBackend = (
  ts: UnstableTypeScript,
  astModule: UnstableAstModule,
  currentDirectory: string,
  version: string,
) => {
  const ast = createUnstableAst(astModule)
  const virtualConfigs = new Map<string, string>()
  // Every JSON file the compiler asked for, which includes the tsconfigs others extend.
  const jsonFilesRead = new Set<string>()
  const recordJsonFile = (fileName: string) => {
    if (fileName.endsWith('.json') && !virtualConfigs.has(fileName)) jsonFilesRead.add(fileName)
  }
  const readListeners = new Set<(fileName: string) => void>()
  const api = new ts.API({
    cwd: currentDirectory,
    fs: {
      readFile: (fileName) => {
        recordJsonFile(fileName)
        for (const listener of readListeners) listener(fileName)
        return virtualConfigs.get(fileName)
      },
      fileExists: (fileName) => {
        recordJsonFile(fileName)
        return virtualConfigs.has(fileName) ? true : undefined
      },
    },
  })
  // Unpredictable, so a generated config never shadows a real file of the same name.
  const nextConfigName = (directory = currentDirectory) =>
    toFileName(`__typescript_bridge_${randomUUID()}__.tsconfig.json`, directory)

  /**
   * Opens tsconfig files as projects, in order, with the snapshot that keeps them alive.
   * 7.0 reuses the file contents of earlier snapshots, except for what `fileChanges` names.
   */
  const openProjects = (configNames: readonly string[], fileChanges: FileChanges) => {
    const snapshot = api.updateSnapshot({ openProjects: [...configNames], fileChanges })
    try {
      // An open project is carried into every later snapshot until it is closed. This snapshot
      // keeps its own projects either way, so disposing it later is all that is left to do.
      api.updateSnapshot({ closeProjects: [...configNames] }).dispose()
      const projects = snapshot.getProjects()
      return {
        snapshot,
        projects: configNames.map((name) => {
          const project = projects.find(({ configFileName }) => configFileName === name)
          if (project === undefined) throw new Error(`TypeScript 7.0 did not open ${name}.`)
          return project
        }),
      }
    } catch (error) {
      snapshot.dispose()
      throw error
    }
  }

  const configParsingDiagnosticsOf = (configNames: readonly string[]) => {
    // `invalidateAll` leaves out tsconfigs and the files they extend, so they are named.
    const { snapshot, projects } = openProjects(configNames, {
      changed: [...configNames, ...jsonFilesRead],
    })
    try {
      return projects.map(({ program }) => program.getConfigFileParsingDiagnostics())
    } finally {
      snapshot.dispose()
    }
  }

  // 7.0 has no call that resolves `extends`, but it reads the file it resolved to, and before
  // the files that one extends. For a package it reads the package.json first.
  const resolveExtended = (specifier: string, directory: string) => {
    const name = nextConfigName(directory)
    const filesRead: string[] = []
    const listener = (fileName: string) => filesRead.push(fileName)
    virtualConfigs.set(name, JSON.stringify({ extends: specifier, files: [] }))
    readListeners.add(listener)
    try {
      api.parseConfigFile(name)
    } finally {
      readListeners.delete(listener)
      virtualConfigs.delete(name)
    }
    const resolved = filesRead.find(
      (fileName) => fileName !== name && !fileName.endsWith('/package.json'),
    )
    return resolved !== undefined && existsSync(resolved) ? resolved : undefined
  }
  const readConfigText = (fileName: string) =>
    virtualConfigs.get(fileName) ?? readFileSync(fileName, 'utf8')
  const readRawConfig = createUnstableRawConfigReader(resolveExtended, readConfigText)

  const readEnumValues = createUnstableEnumReader((compilerOptions) => {
    const name = nextConfigName()
    virtualConfigs.set(name, JSON.stringify({ compilerOptions, files: [] }))
    try {
      return api.parseConfigFile(name).options
    } finally {
      virtualConfigs.delete(name)
    }
  })

  const openConfigs = (texts: readonly string[]) => {
    const names = texts.map((text) => {
      const name = nextConfigName()
      virtualConfigs.set(name, text)
      return name
    })
    try {
      return configParsingDiagnosticsOf(names)
    } finally {
      for (const name of names) virtualConfigs.delete(name)
    }
  }
  const { probe, support } = createUnstableSupportProbe(openConfigs, builtIn)
  const helpers = createApiHelpers(currentDirectory, hasCaseSensitiveFileNames)
  const livePrograms = new Set<Program>()

  const createProgram = (
    rootFiles: readonly DocumentIdentifier[],
    options: CompilerOptions,
    defaults: DefaultsMode | undefined,
  ) => {
    const {
      configFilePath,
      pathsBasePath,
      ...rest
    }: CompilerOptions & { pathsBasePath?: unknown } = options
    // 7.0's parseConfigFile leaves `paths` relative to the tsconfig's directory, but the
    // generated options sit in the current directory.
    const withPathsResolved =
      rest.paths !== undefined && typeof pathsBasePath === 'string'
        ? { ...rest, paths: absolutizePaths(rest.paths, pathsBasePath) }
        : rest
    const prepared = prepareConfigJson(withPathsResolved, defaults)
    probe(prepared.json)
    const adapted = adaptConfigJson(prepared.json, prepared.defaultKeys, support)
    // As in 7.1, relative paths in the options start at the current directory, while `@types`
    // and the default `rootDir` are looked up from the tsconfig that the options came from.
    const optionsName = nextConfigName()
    const configName = configFilePath
      ? nextConfigName(dirname(toFileName(configFilePath, currentDirectory)))
      : nextConfigName()
    const generatedNames = [optionsName, configName]
    virtualConfigs.set(optionsName, JSON.stringify({ compilerOptions: adapted.json }))
    virtualConfigs.set(
      configName,
      JSON.stringify({
        extends: optionsName,
        files: rootFiles.map((file) => toFileName(file, currentDirectory)),
      }),
    )
    const deleteGeneratedConfigs = () => {
      for (const name of generatedNames) virtualConfigs.delete(name)
    }
    const {
      snapshot,
      projects: [project],
    } = (() => {
      try {
        return openProjects([configName], { invalidateAll: true })
      } catch (error) {
        deleteGeneratedConfigs()
        throw error
      }
    })()
    const guard = createDisposeGuard('program')
    const native = project.program
    const { alive } = guard
    const isGenerated = ({ fileName }: Diagnostic) =>
      fileName !== undefined && generatedNames.includes(fileName)
    // 7.1 has no file for the options: it reports errors about them without a location, and
    // where 7.0 names the tsconfig, it leaves the path empty or names the caller's own.
    const withoutGeneratedConfig = (diagnostic: Diagnostic): Diagnostic => {
      const { messageChain, relatedInformation } = diagnostic
      const related = relatedInformation?.filter((information) => !isGenerated(information))
      return withoutUndefined({
        ...(isGenerated(diagnostic) ? withoutLocation(diagnostic) : diagnostic),
        text: diagnostic.text
          .replaceAll(configName, '')
          .replaceAll(basename(configName), basename(configFilePath ?? '')),
        messageChain: messageChain?.map(withoutGeneratedConfig),
        relatedInformation: related?.length ? related.map(withoutGeneratedConfig) : undefined,
      })
    }
    // TypeScript 7.0 sends neither positions nor source lines.
    const located = (diagnostics: readonly Diagnostic[]) =>
      locateDiagnostics(
        diagnostics.map(withoutGeneratedConfig),
        (fileName) => native.getSourceFile(fileName)?.text,
      )
    const perFile =
      (method: FileDiagnostics) => (file?: DocumentIdentifier | readonly DocumentIdentifier[]) => {
        guard.ensureAlive()
        if (file === undefined) return located(method())
        // 7.0 takes a single file per call.
        const files = Array.isArray(file) ? file : [file]
        return located(
          files.flatMap((one: DocumentIdentifier) => method(toFileName(one, currentDirectory))),
        )
      }
    const configParsingErrors = () =>
      native
        .getConfigFileParsingDiagnostics()
        .filter(({ code }) => !virtualConfigArtifacts.includes(code))
    const { configFilePath: _generated, ...nativeOptions } = readEnumValues(project.compilerOptions)
    const compiledOptions: CompilerOptions =
      configFilePath === undefined ? nativeOptions : { ...nativeOptions, configFilePath }
    const dispose = () => {
      if (!guard.markDisposed()) return
      livePrograms.delete(program)
      snapshot.dispose()
      deleteGeneratedConfigs()
    }
    // The generated tsconfig gives 7.0 a config file. Without one, 7.1 rejects `incremental` and
    // does not compare the common source directory with the directory of the config.
    const programErrors = () => {
      const errors = [...configParsingErrors(), ...native.getProgramDiagnostics()]
      if (configFilePath) return errors
      const incrementalErrors =
        rest.incremental && !rest.tsBuildInfoFile
          ? [
              configError(
                5074,
                "Option '--incremental' is only valid with a known configuration file (like 'tsconfig.json') or when '--tsBuildInfoFile' is explicitly provided.",
              ),
            ]
          : []
      return [
        ...errors.filter(({ code }) => code !== commonSourceDirectoryDiffers),
        ...incrementalErrors,
      ]
    }
    const fileNameOf = (file: DocumentIdentifier) => toFileName(file, currentDirectory)
    const sourceFileOf = (file: DocumentIdentifier) => {
      const sourceFile = native.getSourceFile(fileNameOf(file))
      if (sourceFile === undefined) throw new Error(`source file not found: ${fileNameOf(file)}`)
      return sourceFile
    }
    const projectOf = lazy(
      (): Project => ({
        program,
        checker: guardChecker(
          createUnstableChecker(
            ts,
            project.checker,
            ast,
            version,
            compiledOptions,
            {
              fileNameOf,
              sourceFileOf,
              printNode: (node, options) => project.emitter.printNode(node, options),
            },
            guard.ensureAlive,
          ),
          guard.ensureAlive,
        ),
        configFileName: undefined,
        currentDirectory,
      }),
    )
    // By name, since the source file may come from another program, as 7.1 allows.
    const testFile = (test: (sourceFile: ForeignNode) => boolean) =>
      alive(({ fileName }: SourceFile) => {
        const sourceFile = native.getSourceFile(fileName)
        return sourceFile !== undefined && test(sourceFile)
      })
    const getSourceFile = alive((file: DocumentIdentifier) => {
      const sourceFile = native.getSourceFile(fileNameOf(file))
      return sourceFile === undefined ? undefined : ast.wrapSourceFile(sourceFile)
    })
    const program: Program = {
      ...createProgramHelpers(compiledOptions, getSourceFile, helpers.getCanonicalFileName, guard),
      getCurrentDirectory: () => currentDirectory,
      getCompilerOptions: alive(() => compiledOptions),
      getRootFileNames: alive(() => project.rootFiles),
      getSourceFileNames: alive(() => native.getSourceFileNames()),
      getSourceFile,
      isSourceFileFromExternalLibrary: testFile((file) =>
        native.isSourceFileFromExternalLibrary(file),
      ),
      isSourceFileDefaultLibrary: testFile((file) => native.isSourceFileDefaultLibrary(file)),
      getSyntacticDiagnostics: perFile((file) => native.getSyntacticDiagnostics(file)),
      getBindDiagnostics: perFile((file) => native.getBindDiagnostics(file)),
      getSemanticDiagnostics: perFile((file) => native.getSemanticDiagnostics(file)),
      getSuggestionDiagnostics: perFile((file) => native.getSuggestionDiagnostics(file)),
      getDeclarationDiagnostics: perFile((file) => native.getDeclarationDiagnostics(file)),
      // Invalid option values surface as config parsing errors of the generated tsconfig.
      // 7.1 has no config file here and reports them for the program instead.
      getProgramDiagnostics: alive(() => located(programErrors())),
      getGlobalDiagnostics: alive(() => located(native.getGlobalDiagnostics())),
      getConfigFileParsingDiagnostics: alive(() => []),
      getProject: alive(projectOf),
      dispose,
      [disposeSymbol]: dispose,
    }
    livePrograms.add(program)
    // 7.0 keeps parsing options it removed and only reports them for the program. They stay
    // in the config, so the program reports the same errors for them as 7.1 does.
    const removed = optionsNamedIn(native.getProgramDiagnostics(), removedOptionCodes)
    return {
      program,
      approximations: [
        ...adapted.approximations.filter(({ option }) => !removed.has(option)),
        ...unhonoredApproximations(prepared.json, prepared.defaultKeys, removed),
      ],
    }
  }

  const parseConfig = (configFileName: string): ParsedCommandLine => {
    const parsed = api.parseConfigFile(configFileName)
    const { raw, circularity } = readRawConfig(configFileName)
    // 7.0's parseConfigFile leaves the errors out; the project opened from the file has them.
    // That list also holds the JSON syntax errors (TS1xxx), which 7.1's parseConfigFile omits.
    // Opening a config that extends itself would never return, so only that error is reported.
    const [diagnostics = []] =
      circularity === undefined
        ? configParsingDiagnosticsOf([configFileName])
        : [[circularityError(circularity)]]
    const errors = diagnostics.filter(({ code }) => code < 1000 || code >= 2000)
    return withoutUndefined({
      fileNames: parsed.fileNames,
      options: markFromConfigFile(readEnumValues(parsed.options)),
      errors: locateDiagnostics(errors, readConfigText),
      ...configFileFields(raw, configFileName),
    })
  }

  /** Lets TypeScript find `text` under a file name, in place of a real file of that name. */
  const withConfigText = <T>(fileName: string, text: string, run: () => T) => {
    virtualConfigs.set(fileName, text)
    try {
      return run()
    } finally {
      virtualConfigs.delete(fileName)
      // 7.0 remembers the text, so the next config that extends this file has to name it.
      jsonFilesRead.add(fileName)
    }
  }

  const parseConfigFileTextToJson = (
    fileName: string,
    jsonText: string,
  ): ReadConfigFileResponse => {
    const configFileName = toFileName(fileName, currentDirectory)
    const { config = {}, root, hasSyntaxErrors } = parseConfigText(jsonText)
    // 7.0 crashes on a list with an object in it, so it only gets to see objects.
    if (root !== undefined && !root.isObject) {
      if (Object.keys(config).length > 0) return { config }
      const error = {
        ...configError(
          rootNotAnObject,
          "The root value of a 'tsconfig.json' file must be an object.",
        ),
        fileName: configFileName,
        pos: root.pos,
        end: root.end,
      }
      return withoutUndefined({ config, error: locateDiagnostics([error], () => jsonText)[0] })
    }
    if (root !== undefined && !hasSyntaxErrors) return { config }
    // TypeScript words the error, among those about the options and files the text asks for.
    const [errors = []] = withConfigText(configFileName, jsonText, () =>
      readRawConfig(configFileName).circularity === undefined
        ? configParsingDiagnosticsOf([configFileName])
        : [],
    )
    const [error] = locateDiagnostics(
      errors.filter(({ code }) => code >= 1000 && code < 2000),
      () => jsonText,
    )
    return withoutUndefined({ config, error })
  }

  const readConfigFile = (file: DocumentIdentifier): ReadConfigFileResponse => {
    const fileName = toFileName(file, currentDirectory)
    const text = (() => {
      try {
        return readFileSync(fileName, 'utf8')
      } catch {
        return undefined
      }
    })()
    return text === undefined
      ? { config: {}, error: unreadableFileError(fileName) }
      : parseConfigFileTextToJson(fileName, text)
  }

  const parseJsonConfigFileContent = (
    json: unknown,
    { configFileName, configDirectory }: JsonConfigFileLocation,
  ): ParsedCommandLine => {
    const name =
      configFileName === undefined
        ? nextConfigName(toFileName(configDirectory as string, currentDirectory))
        : toFileName(configFileName, currentDirectory)
    const parsed = withConfigText(name, JSON.stringify(json ?? {}), () => parseConfig(name))
    const { configFilePath, ...unnamedOptions } = parsed.options
    const withoutGeneratedName = (error: Diagnostic): Diagnostic => {
      // A location in the generated text is not meaningful to the caller.
      const located = error.fileName === name ? withoutLocation(error) : error
      if (configFileName !== undefined) return located
      // Directory-only calls have no config file name in 7.1.
      return withoutUndefined({
        ...located,
        text: located.text.replaceAll(name, ''),
        messageChain: located.messageChain?.map(withoutGeneratedName),
        relatedInformation: located.relatedInformation?.map(withoutGeneratedName),
      })
    }
    return {
      ...parsed,
      options: configFileName === undefined ? unnamedOptions : parsed.options,
      errors: parsed.errors.map(withoutGeneratedName),
    }
  }

  return {
    createProgram,
    ...helpers,
    parseConfigFile: (file: DocumentIdentifier) => parseConfig(toFileName(file, currentDirectory)),
    readConfigFile,
    parseConfigFileTextToJson,
    parseJsonConfigFileContent,
    parseCommandLine: (_commandLine: readonly string[]): ParsedCommandLine => {
      throw new UnavailableError('parseCommandLine', version)
    },
    checkerCapability: (method: CheckerMethod) => unstableCheckerCapability(ts, method),
    close: () => {
      for (const program of livePrograms) program.dispose()
      api.close()
    },
  }
}
