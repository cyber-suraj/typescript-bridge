import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isIdentifier, type Node, SyntaxKind } from '../src/ast'
import {
  API,
  type CheckerFeature,
  type Symbol as CheckerSymbol,
  UnavailableError,
} from '../src/sync'

const fixture = fileURLToPath(new URL('fixtures/checker/', import.meta.url))
type Version = '4.9' | '5.9' | '6.0' | '7.0' | '7.1'

const declaredInFixture = (symbol: CheckerSymbol | undefined) =>
  symbol?.declarations.some((declaration) => /checker\.ts$/i.test(declaration.path)) ?? false

/** What the checker says about every identifier of the fixture, method by method. */
const describeFixture = (version: Version) => {
  using api = new API({ cwd: fixture, typescript: `typescript-${version}` })
  using program = api.createProgram(['checker.ts'], {})
  const sourceFile = program.getSourceFile('checker.ts')
  if (sourceFile === undefined) throw new Error('checker.ts is not in the program.')
  const { checker } = program.getProject()
  // A method the installed version lacks reports `unavailable`; the others must agree with 7.1.
  const ask = <T>(feature: CheckerFeature, answer: () => T) =>
    api.bridge.capability(feature) === 'unavailable' ? 'unavailable' : answer()

  const identifiers: Node[] = []
  const collect = (node: Node) => {
    if (isIdentifier(node)) identifiers.push(node)
    node.forEachChild(collect)
  }
  collect(sourceFile)

  return identifiers.map((identifier) => {
    const symbol = checker.getSymbolAtLocation(identifier)
    const type = checker.getTypeAtLocation(identifier)
    const signatures = type.getCallSignatures()
    return {
      text: identifier.getText(sourceFile),
      parent: SyntaxKind[identifier.parent.kind],
      symbol: symbol && {
        name: symbol.name,
        flags: symbol.flags,
        declarations: symbol.declarations.map((declaration) => declaration.resolve()?.kind),
        documentation: checker.getDocumentationCommentOfSymbol(symbol),
        string: ask('checker.symbolToString', () => checker.symbolToString(symbol)),
        exportSymbol: checker.getExportSymbolOfSymbol(symbol).name,
      },
      type: {
        string: checker.typeToString(type),
        flags: type.flags,
        apparent: checker.typeToString(type.getApparentType()),
        // Lib types list their members in an order that differs between versions.
        properties: declaredInFixture(type.getSymbol())
          ? type.getProperties().map((property) => property.name)
          : undefined,
        stringIndex: (() => {
          const stringIndex = type.getStringIndexType()
          return stringIndex && checker.typeToString(stringIndex)
        })(),
        baseTypes: checker.getBaseTypes(type).map((base) => checker.typeToString(base)),
        isArray: checker.isArrayType(type),
        isTuple: checker.isTupleType(type),
        nonNullable: checker.typeToString(checker.getNonNullableType(type)),
        widened: checker.typeToString(checker.getWidenedType(type)),
        assignableToString: checker.isTypeAssignableTo(type, checker.getStringType()),
        valueProperty: ask('checker.getTypeOfPropertyOfType', () => {
          const value = checker.getTypeOfPropertyOfType(type, 'value')
          return value && checker.typeToString(value)
        }),
      },
      signatures: signatures.map((signature) => ({
        returns: checker.typeToString(checker.getReturnTypeOfSignature(signature)),
        sameReturn: signature.getReturnType() === checker.getReturnTypeOfSignature(signature),
        parameters: signature.getParameters().map((parameter) => parameter.name),
        rest: signature.hasRestParameter,
        predicate: checker.getTypePredicateOfSignature(signature)?.parameterName,
        string: ask('checker.signatureToString', () => checker.signatureToString(signature)),
      })),
      // Asking twice gives the same objects, as 7.1's checker does.
      identity:
        checker.getTypeAtLocation(identifier) === type &&
        checker.getSymbolAtLocation(identifier) === symbol,
    }
  })
}

const reference = describeFixture('7.1')

describe.each(['4.9', '5.9', '6.0', '7.0'] as const)('TypeScript %s', (version) => {
  it('answers checker questions as TypeScript 7.1 does', () => {
    expect(reference.length).toBeGreaterThan(30)
    const answers = describeFixture(version).map((answer, index) => {
      const expected = reference[index]
      // TypeScript 7.0 types an identifier inside a type reference as `any`; 7.1 fixed it.
      if (version === '7.0' && answer.parent === 'TypeReference' && expected !== undefined) {
        expect(answer.type.string).toBe('any')
        return { ...answer, type: expected.type }
      }
      return answer
    })
    const comparable = (value: unknown, expected: unknown): unknown =>
      value === 'unavailable'
        ? expected
        : Array.isArray(value)
          ? value.map((item, index) => comparable(item, (expected as unknown[])?.[index]))
          : value !== null && typeof value === 'object'
            ? Object.fromEntries(
                Object.entries(value).map(([key, item]) => [
                  key,
                  comparable(item, (expected as Record<string, unknown>)?.[key]),
                ]),
              )
            : value
    expect(comparable(answers, reference)).toEqual(reference)
  })
})

describe('checker capability', () => {
  it('throws UnavailableError for methods the installed version lacks', () => {
    using api = new API({ cwd: fixture, typescript: 'typescript-7.0' })
    expect(api.bridge.capability('checker.symbolToString')).toBe('unavailable')
    using program = api.createProgram(['checker.ts'], {})
    const { checker } = program.getProject()
    const sourceFile = program.getSourceFile('checker.ts')
    const module = sourceFile && checker.getSymbolAtLocation(sourceFile)
    const [symbol] = module === undefined ? [] : checker.getExportsOfModule(module)
    if (symbol === undefined) throw new Error('checker.ts has no exports.')
    expect(() => checker.symbolToString(symbol)).toThrow(UnavailableError)
  })

  it('makes the checker throw once its program is disposed', () => {
    using api = new API({ cwd: fixture, typescript: 'typescript-5.9' })
    const program = api.createProgram(['checker.ts'], {})
    const { checker } = program.getProject()
    program.dispose()
    expect(() => checker.getAnyType()).toThrow()
  })
})

describe.each(['4.9', '5.9', '6.0', '7.0', '7.1'] as const)(
  'source file TypeScript %s',
  (version) => {
    it('returns the module type for an external source file', () => {
      using api = new API({ cwd: fixture, typescript: `typescript-${version}` })
      using program = api.createProgram(['checker.ts'], {})
      const sourceFile = program.getSourceFile('checker.ts')
      if (sourceFile === undefined) throw new Error('checker.ts is not in the program.')
      const { checker } = program.getProject()
      const type = checker.getTypeAtLocation(sourceFile)
      const symbol = checker.getSymbolAtLocation(sourceFile)
      expect(symbol).toBeDefined()
      expect(type.getSymbol()).toBe(symbol)
      expect(
        type
          .getProperties()
          .map((property) => property.name)
          .sort(),
      ).toEqual([
        'Base',
        'Color',
        'Counter',
        'Derived',
        'box',
        'boxed',
        'counter',
        'green',
        'isText',
        'join',
        'joined',
        'literal',
        'numbers',
        'optional',
        'pair',
      ])
      expect(checker.typeToString(type)).toMatch(/^typeof import\(.*checker"\)$/)
      expect(checker.getTypeAtLocation(sourceFile)).toBe(type)
    })
    it('returns a type for a script source file', () => {
      using api = new API({ cwd: fixture, typescript: `typescript-${version}` })
      using program = api.createProgram(['script.ts'], {})
      const sourceFile = program.getSourceFile('script.ts')
      if (sourceFile === undefined) throw new Error('script.ts is not in the program.')
      const { checker } = program.getProject()
      const type = checker.getTypeAtLocation(sourceFile)
      expect(checker.typeToString(type)).toBe('any')
      expect(type.getSymbol()).toBeUndefined()
      expect(type.getProperties()).toEqual([])
    })
  },
)

describe.each(['4.9', '5.0', '5.9', '6.0', '7.1'] as const)(
  'literal predicates (TypeScript %s)',
  (version) => {
    it('recognizes boolean literals without treating boolean as a literal', () => {
      using api = new API({ cwd: fixture, typescript: `typescript-${version}` })
      using program = api.createProgram(['checker.ts'], {})
      const { checker } = program.getProject()
      expect([
        checker.getTrueType().isLiteralType(),
        checker.getFalseType().isLiteralType(),
      ]).toEqual([true, true])
      expect(checker.getBooleanType().isLiteralType()).toBe(false)
      if (api.bridge.capability('checker.getStringLiteralType') !== 'unavailable') {
        expect(checker.getStringLiteralType('example').isLiteralType()).toBe(true)
      }
      if (api.bridge.capability('checker.getNumberLiteralType') !== 'unavailable') {
        expect(checker.getNumberLiteralType(42).isLiteralType()).toBe(true)
      }
      expect(checker.getStringType().isLiteralType()).toBe(false)
      expect(checker.getNumberType().isLiteralType()).toBe(false)
    })
  },
)

describe.each(['4.9', '5.0', '5.9', '6.0', '7.0', '7.1'] as const)(
  'bigint literal predicates (TypeScript %s)',
  (version) => {
    it('recognizes a bigint literal without treating bigint as a literal', () => {
      using api = new API({ cwd: fixture, typescript: `typescript-${version}` })
      using program = api.createProgram(['bigint.ts'], {})
      const sourceFile = program.getSourceFile('bigint.ts')
      if (sourceFile === undefined) throw new Error('bigint.ts is not in the program.')
      const { checker } = program.getProject()
      const answers: Record<string, boolean> = {}
      const collect = (node: Node) => {
        if (isIdentifier(node)) {
          answers[node.getText(sourceFile)] = checker.getTypeAtLocation(node).isLiteralType()
        }
        node.forEachChild(collect)
      }
      collect(sourceFile)
      expect(answers).toEqual({ literalBigInt: true, plainBigInt: false })
    })
  },
)
