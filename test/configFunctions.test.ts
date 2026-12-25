import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { API as AsyncAPI } from '../src/async'
import { API, type Diagnostic, type JsonConfigFileLocation, UnavailableError } from '../src/sync'

const project = mkdtempSync(join(tmpdir(), 'typescript-bridge-config-'))
const write = (file: string, text: string) => {
  mkdirSync(dirname(join(project, file)), { recursive: true })
  writeFileSync(join(project, file), text)
}
afterAll(() => rmSync(project, { recursive: true, force: true }))

for (const file of ['a.ts', 'src/b.ts', 'src/deep/c.ts']) write(file, 'export {}\n')
write('base.json', '{ "compilerOptions": { "strict": true }, "compileOnSave": true }')
write('src/tsconfig.json', '{ "files": ["b.ts"] }')
write('arguments.txt', 'a.ts --strict')

const olderVersions = ['4.9', '5.0', '5.9', '6.0', '7.0'] as const
const openAPI = (version: string) => new API({ cwd: project, typescript: `typescript-${version}` })

/** What is the same in every version: the wording of some messages differs. */
const comparable = ({ code, fileName, pos, end, startPosition, endPosition }: Diagnostic) => ({
  code,
  fileName,
  pos,
  end,
  startPosition,
  endPosition,
})

const texts = {
  'plain.json': '{ "files": ["a.ts"], "extends": "./base.json", "custom": { "a": [1, true] } }',
  'comments.json': '\uFEFF// A comment.\n{ "files": ["a.ts",], /* Another. */ }',
  'empty.json': '',
  'only-a-comment.json': '// Nothing.\n',
  'missing-comma.json': '{\n  "files": ["a.ts"]\n  "include": []\n}',
  'unclosed.json': '{ "files": ["a.ts"]',
  'two-errors.json': '{ "files": ["a.ts" "b.ts"], "include": ["src" "lib"] }',
  'list.json': '["a.ts"]',
  'string.json': '// A comment.\n"a.ts"',
  'invalid-option.json': '{ "compilerOptions": { "target": "nope" } }',
  'proto-key.json':
    '{ "files": ["a.ts"], "__proto__": { "compileOnSave": true, "list": [{ "__proto__": { "a": 1 } }] } }',
}
type TextName = keyof typeof texts
const textNames = Object.keys(texts) as TextName[]
for (const [name, text] of Object.entries(texts)) write(name, text)

const readAnswers = (version: string, file: string) => {
  using api = openAPI(version)
  const { config, error } = api.readConfigFile(file)
  return { config, error: error && comparable(error) }
}
const textAnswers = (version: string, name: TextName) => {
  using api = openAPI(version)
  const { config, error } = api.parseConfigFileTextToJson(`virtual/${name}`, texts[name])
  return { config, error: error && comparable(error) }
}

const inProject: JsonConfigFileLocation = { configDirectory: '.' }
const contents: Record<string, [json: unknown, location: JsonConfigFileLocation]> = {
  'files and options': [
    { files: ['a.ts'], compilerOptions: { strict: true, outDir: 'out', lib: ['es2020'] } },
    inProject,
  ],
  'a search for files': [{ include: ['src'], exclude: ['src/deep'] }, inProject],
  'another directory': [{ files: ['b.ts'] }, { configDirectory: 'src' }],
  'a config file name': [{ files: ['b.ts'] }, { configFileName: 'src/tsconfig.json' }],
  'a config file that does not exist': [{ files: ['a.ts'] }, { configFileName: 'virtual.json' }],
  'an extended config': [{ extends: './base.json', files: ['a.ts'] }, inProject],
  'an invalid option': [{ files: ['a.ts'], compilerOptions: { target: 'nope' } }, inProject],
  'an unknown option': [{ files: ['a.ts'], compilerOptions: { nope: 1 } }, inProject],
  'no matching files': [{ include: ['nothing'] }, inProject],
  'an empty object': [{}, { configDirectory: 'src' }],
  null: [null, { configDirectory: 'src' }],
}
const contentAnswers = (version: string, name: string) => {
  using api = openAPI(version)
  const [json, location] = contents[name] as (typeof contents)[string]
  const { errors, ...parsed } = api.parseJsonConfigFileContent(json, location)
  return { ...parsed, errors: errors.map(comparable) }
}

const commandLines: Record<string, string[]> = {
  'files and options': ['a.ts', '--strict', '--target', 'es2020', '--outDir', 'out'],
  'a project': ['-p', 'src'],
  'a list of paths': ['--typeRoots', 'types,src/types', 'a.ts'],
  'a response file': ['@arguments.txt'],
  'an unknown option': ['--nope', 'a.ts'],
  'a path without its value': ['a.ts', '--outDir'],
  'a name without its value': ['--jsxFactory'],
  'a number without its value': ['--maxNodeModuleJsDepth'],
  nothing: [],
}
const commandLineAnswers = (version: string, name: string) => {
  using api = openAPI(version)
  const { fileNames, options, errors } = api.parseCommandLine(commandLines[name] as string[])
  return { fileNames, options, errors: errors.map(comparable) }
}

describe.each(olderVersions)('on TypeScript %s, as on 7.1', (version) => {
  it.each([...textNames, 'missing.json', 'src'])('readConfigFile reads %s', (file) => {
    expect(readAnswers(version, file)).toEqual(readAnswers('7.1', file))
  })

  it.each(textNames)('parseConfigFileTextToJson parses %s', (name) => {
    expect(textAnswers(version, name)).toEqual(textAnswers('7.1', name))
  })

  it.each(Object.keys(contents))('parseJsonConfigFileContent takes %s', (name) => {
    expect(contentAnswers(version, name)).toEqual(contentAnswers('7.1', name))
  })

  it.skipIf(version === '7.0').each(Object.keys(commandLines))(
    'parseCommandLine takes %s',
    (name) => {
      expect(commandLineAnswers(version, name)).toEqual(commandLineAnswers('7.1', name))
    },
  )
})

describe.each([...olderVersions, '7.1'])('on TypeScript %s', (version) => {
  it('leaves the JSON it is given and the file of the same name alone', () => {
    using api = openAPI(version)
    const json = { files: ['deep/c.ts'] }
    const location = { configFileName: 'src/tsconfig.json' }
    expect(api.parseJsonConfigFileContent(json, location).fileNames).toEqual([
      expect.stringMatching(/\/src\/deep\/c\.ts$/),
    ])
    expect(json).toEqual({ files: ['deep/c.ts'] })
    expect(api.parseConfigFile('src/tsconfig.json').fileNames).toEqual([
      expect.stringMatching(/\/src\/b\.ts$/),
    ])
  })

  it('returns options that keep the defaults of the installed TypeScript', () => {
    using api = openAPI(version)
    const { fileNames, options } = api.parseJsonConfigFileContent({ files: ['a.ts'] }, inProject)
    using program = api.createProgram(fileNames, options)
    expect(program.getCompilerOptions()).not.toHaveProperty('strict')
  })
})

it('takes the first object of a list on TypeScript 7.0, as 7.1 does', () => {
  const text = '[1, { "files": ["a.ts"] }]'
  using api = openAPI('7.0')
  using reference = openAPI('7.1')
  expect(api.parseConfigFileTextToJson('list.json', text)).toEqual(
    reference.parseConfigFileTextToJson('list.json', text),
  )
})

it('throws UnavailableError for parseCommandLine on TypeScript 7.0', async () => {
  using api = openAPI('7.0')
  expect(api.bridge.capability('parseCommandLine')).toBe('unavailable')
  expect(() => api.parseCommandLine([])).toThrow(UnavailableError)
  await using asyncApi = new AsyncAPI({ cwd: project, typescript: 'typescript-7.0' })
  await expect(asyncApi.parseCommandLine([])).rejects.toThrow(UnavailableError)
})

it('answers the same through the async entry', async () => {
  using api = openAPI('6.0')
  await using asyncApi = new AsyncAPI({ cwd: project, typescript: 'typescript-6.0' })
  const json = { files: ['a.ts'] }
  expect(await asyncApi.readConfigFile('plain.json')).toEqual(api.readConfigFile('plain.json'))
  expect(await asyncApi.parseConfigFileTextToJson('x.json', '{')).toEqual(
    api.parseConfigFileTextToJson('x.json', '{'),
  )
  expect(await asyncApi.parseJsonConfigFileContent(json, inProject)).toEqual(
    api.parseJsonConfigFileContent(json, inProject),
  )
  expect(await asyncApi.parseCommandLine(['a.ts'])).toEqual(api.parseCommandLine(['a.ts']))
})

// Generated 7.0 config paths must not appear in messages for directory-only callers.
describe('directory-only config diagnostic messages on TypeScript 7.0', () => {
  it.each([
    { json: { include: ['nope'] }, code: 18003 },
    { json: { files: [] }, code: 18002 },
  ])('matches 7.1 for diagnostic $code', ({ json, code }) => {
    using api = openAPI('7.0')
    using reference = openAPI('7.1')
    const actual = api
      .parseJsonConfigFileContent(json, inProject)
      .errors.find((d) => d.code === code)
    const expected = reference
      .parseJsonConfigFileContent(json, inProject)
      .errors.find((d) => d.code === code)
    expect(expected).toBeDefined()
    expect(actual?.text).toEqual(expected?.text)
  })
})
