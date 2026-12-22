import type { ForeignAst, ForeignNode } from '../ast/createForeignAst'
import { createEnumTranslator, createFlagTranslator } from '../ast/enumTranslator'
import type { Capability } from '../capability'
import {
  type Checker,
  type CheckerMethod,
  type Symbol as CheckerSymbol,
  type IndexInfo,
  type NodeHandle,
  type Signature,
  type Type,
  type TypePredicate,
  UnavailableError,
} from '../checker'
import type { Declaration, Node } from '../typescript71/dist/ast/ast.js'
import { SymbolFlags } from '../typescript71/enums/symbolFlags.js'
import { SymbolFormatFlags } from '../typescript71/enums/symbolFormatFlags.js'
import { SyntaxKind } from '../typescript71/enums/syntaxKind.js'
import { TypeFlags } from '../typescript71/enums/typeFlags.js'
import { TypeFormatFlags } from '../typescript71/enums/typeFormatFlags.js'
import { TypePredicateKind } from '../typescript71/enums/typePredicateKind.js'

type EnumObject = Readonly<Record<string, string | number>>

type ClassicNode = ForeignNode & { getSourceFile: () => { fileName: string } }

export type ClassicSymbol = {
  name: string
  escapedName: string
  flags: number
  declarations?: readonly ClassicNode[]
  valueDeclaration?: ClassicNode
  parent?: ClassicSymbol
  members?: ReadonlyMap<string, ClassicSymbol>
  exports?: ReadonlyMap<string, ClassicSymbol>
  getDocumentationComment: (checker: unknown) => unknown
}

export type ClassicType = {
  id: number
  flags: number
  objectFlags?: number
  aliasSymbol?: ClassicSymbol
  aliasTypeArguments?: readonly ClassicType[]
  getSymbol: () => ClassicSymbol | undefined
  getProperties: () => readonly ClassicSymbol[]
  getProperty: (name: string) => ClassicSymbol | undefined
  getCallSignatures: () => readonly ClassicSignature[]
  getConstructSignatures: () => readonly ClassicSignature[]
  getNonNullableType: () => ClassicType
  getStringIndexType: () => ClassicType | undefined
  getNumberIndexType: () => ClassicType | undefined
  getBaseTypes: () => readonly ClassicType[] | undefined
  isUnion: () => boolean
  isIntersection: () => boolean
  isLiteral: () => boolean
  isStringLiteral: () => boolean
  isNumberLiteral: () => boolean
  isClassOrInterface: () => boolean
}

export type ClassicSignature = {
  flags: number
  declaration?: ClassicNode
  thisParameter?: ClassicSymbol
  getTypeParameters: () => readonly ClassicType[] | undefined
  getParameters: () => readonly ClassicSymbol[]
  getReturnType: () => ClassicType
}

type ClassicIndexInfo = {
  keyType: ClassicType
  type: ClassicType
  isReadonly: boolean
  declaration?: ClassicNode
}

type ClassicTypePredicate = {
  kind: number
  parameterName?: string
  parameterIndex?: number
  type?: ClassicType
}

export type ClassicTypeChecker = Readonly<Record<string, unknown>>

/** The members of the classic `typescript` module that checker translation uses. */
export type ClassicCheckerTypeScript = {
  version: string
  SymbolFlags: EnumObject
  TypeFlags: EnumObject
  ObjectFlags: EnumObject
  SignatureFlags: EnumObject
  TypeFormatFlags: EnumObject
  SymbolFormatFlags: EnumObject
  TypePredicateKind: EnumObject
  displayPartsToString: (parts: unknown) => string
}

/**
 * Presents a classic `TypeChecker` with TypeScript 7.1's checker shape. Symbols, types and
 * signatures are wrapped once each, so identity holds as in 7.1, and their flags are
 * translated by name. Nodes go through the AST wrapper in both directions.
 */
export const createClassicChecker = (
  ts: ClassicCheckerTypeScript,
  checker: ClassicTypeChecker,
  ast: ForeignAst,
) => {
  const symbolFlagsOf = createFlagTranslator(ts.SymbolFlags, SymbolFlags)
  const toClassicSymbolFlags = createFlagTranslator(SymbolFlags, ts.SymbolFlags)
  const typeFlagsOf = createFlagTranslator(ts.TypeFlags, TypeFlags)
  const toClassicTypeFormatFlags = createFlagTranslator(TypeFormatFlags, ts.TypeFormatFlags)
  const toClassicSymbolFormatFlags = createFlagTranslator(SymbolFormatFlags, ts.SymbolFormatFlags)
  const typePredicateKindOf = createEnumTranslator(
    ts.TypePredicateKind,
    TypePredicateKind,
    TypePredicateKind.Identifier,
  )
  const objectReference = ts.ObjectFlags.Reference as number
  const objectType = ts.TypeFlags.Object as number
  const hasRestParameter = ts.SignatureFlags.HasRestParameter as number

  /** The classic checker's method, or an `UnavailableError` when this version lacks it. */
  const classic = (method: string) => {
    const implementation = checker[method]
    if (typeof implementation !== 'function')
      throw new UnavailableError(`checker.${method}`, ts.version)
    return (...args: readonly unknown[]): unknown => implementation.apply(checker, args)
  }

  const nextId = (() => {
    let id = 0
    return () => {
      id += 1
      return id
    }
  })()

  const toNode = (node: ClassicNode) => ast.wrap(node)
  const fromNode = (node: Node | undefined) =>
    node === undefined ? undefined : (ast.unwrap(node) as ClassicNode)

  const handles = new WeakMap<ClassicNode, NodeHandle<Declaration>>()
  const handleOf = (node: ClassicNode) => {
    const cached = handles.get(node)
    if (cached !== undefined) return cached
    const resolved = toNode(node) as Declaration
    const handle: NodeHandle<Declaration> = {
      kind: resolved.kind,
      path: node.getSourceFile().fileName,
      resolve: () => resolved,
    }
    handles.set(node, handle)
    return handle
  }

  // Each map pairs a classic object with its wrapper; the reverse map takes wrappers back.
  const symbols = new WeakMap<ClassicSymbol, CheckerSymbol>()
  const classicSymbols = new WeakMap<CheckerSymbol, ClassicSymbol>()
  const types = new WeakMap<ClassicType, Type>()
  const classicTypes = new WeakMap<Type, ClassicType>()
  const signatures = new WeakMap<ClassicSignature, Signature>()
  const classicSignatures = new WeakMap<Signature, ClassicSignature>()

  const fromSymbol = (symbol: CheckerSymbol) => {
    const found = classicSymbols.get(symbol)
    if (found === undefined) throw new TypeError('The symbol does not come from this checker.')
    return found
  }
  const fromType = (type: Type) => {
    const found = classicTypes.get(type)
    if (found === undefined) throw new TypeError('The type does not come from this checker.')
    return found
  }
  const fromSignature = (signature: Signature) => {
    const found = classicSignatures.get(signature)
    if (found === undefined) throw new TypeError('The signature does not come from this checker.')
    return found
  }

  const tableOf = (table: ReadonlyMap<string, ClassicSymbol> | undefined) =>
    new Map(
      [...(table ?? new Map<string, ClassicSymbol>())].map(([name, s]) => [name, toSymbol(s)]),
    )

  const toSymbol = (symbol: ClassicSymbol): CheckerSymbol => {
    const cached = symbols.get(symbol)
    if (cached !== undefined) return cached
    const wrapped: CheckerSymbol = {
      id: nextId(),
      name: symbol.name,
      escapedName: symbol.escapedName,
      flags: symbolFlagsOf(symbol.flags),
      get declarations() {
        return (symbol.declarations ?? []).map(handleOf)
      },
      get valueDeclaration() {
        return symbol.valueDeclaration === undefined ? undefined : handleOf(symbol.valueDeclaration)
      },
      getParent: () => (symbol.parent === undefined ? undefined : toSymbol(symbol.parent)),
      getMembers: () => tableOf(symbol.members),
      getExports: () => tableOf(symbol.exports),
      getExportSymbol: () => toSymbol(classic('getExportSymbolOfSymbol')(symbol) as ClassicSymbol),
    }
    symbols.set(symbol, wrapped)
    classicSymbols.set(wrapped, symbol)
    return wrapped
  }
  const toOptionalSymbol = (symbol: unknown) =>
    symbol === undefined ? undefined : toSymbol(symbol as ClassicSymbol)

  const toType = (type: ClassicType): Type => {
    const cached = types.get(type)
    if (cached !== undefined) return cached
    const flags = typeFlagsOf(type.flags)
    const wrapped: Type = {
      id: type.id,
      flags,
      getSymbol: () => toOptionalSymbol(type.getSymbol()),
      getAliasSymbol: () => toOptionalSymbol(type.aliasSymbol),
      getAliasTypeArguments: () => (type.aliasTypeArguments ?? []).map(toType),
      getProperties: () => type.getProperties().map(toSymbol),
      getProperty: (propertyName) => toOptionalSymbol(type.getProperty(propertyName)),
      getApparentType: () => toType(classic('getApparentType')(type) as ClassicType),
      getCallSignatures: () => type.getCallSignatures().map(toSignature),
      getConstructSignatures: () => type.getConstructSignatures().map(toSignature),
      getNonNullableType: () => toType(type.getNonNullableType()),
      getStringIndexType: () => toOptionalType(type.getStringIndexType()),
      getNumberIndexType: () => toOptionalType(type.getNumberIndexType()),
      getBaseTypes: () => type.getBaseTypes()?.map(toType),
      isUnionType: () => type.isUnion(),
      isIntersectionType: () => type.isIntersection(),
      isLiteralType: () =>
        type.isLiteral() || (flags & (TypeFlags.BooleanLiteral | TypeFlags.BigIntLiteral)) !== 0,
      isStringLiteralType: () => type.isStringLiteral(),
      isNumberLiteralType: () => type.isNumberLiteral(),
      isTypeReference: () =>
        (type.flags & objectType) !== 0 && ((type.objectFlags ?? 0) & objectReference) !== 0,
      isClassOrInterface: () => type.isClassOrInterface(),
    }
    types.set(type, wrapped)
    classicTypes.set(wrapped, type)
    return wrapped
  }
  const toOptionalType = (type: unknown) =>
    type === undefined ? undefined : toType(type as ClassicType)
  const toTypes = (list: unknown) => (list as readonly ClassicType[]).map(toType)

  const toSignature = (signature: ClassicSignature): Signature => {
    const cached = signatures.get(signature)
    if (cached !== undefined) return cached
    const wrapped: Signature = {
      id: nextId(),
      get declaration() {
        return signature.declaration === undefined ? undefined : handleOf(signature.declaration)
      },
      hasRestParameter: (signature.flags & hasRestParameter) !== 0,
      getTypeParameters: () => (signature.getTypeParameters() ?? []).map(toType),
      getParameters: () => signature.getParameters().map(toSymbol),
      getThisParameter: () => toOptionalSymbol(signature.thisParameter),
      getReturnType: () => toType(signature.getReturnType()),
    }
    signatures.set(signature, wrapped)
    classicSignatures.set(wrapped, signature)
    return wrapped
  }

  const toIndexInfo = (info: ClassicIndexInfo): IndexInfo => ({
    keyType: toType(info.keyType),
    valueType: toType(info.type),
    isReadonly: info.isReadonly,
    declaration: info.declaration === undefined ? undefined : (handleOf(info.declaration) as never),
  })

  const toTypePredicate = (predicate: ClassicTypePredicate): TypePredicate => ({
    kind: typePredicateKindOf(predicate.kind),
    parameterName: predicate.parameterName,
    parameterIndex: predicate.parameterIndex,
    type: toOptionalType(predicate.type),
  })

  const typeGetter = (method: string) => () => toType(classic(method)() as ClassicType)

  const wrapped: Checker = {
    getSymbolAtLocation: (node) => toOptionalSymbol(classic('getSymbolAtLocation')(fromNode(node))),
    getTypeAtLocation: (node) => {
      const location = fromNode(node)
      // Classic TypeScript assumes declaration nodes have a parent, which a source file lacks.
      if (node.kind === SyntaxKind.SourceFile) {
        const symbol = classic('getSymbolAtLocation')(location)
        if (symbol !== undefined)
          return toType(classic('getTypeOfSymbolAtLocation')(symbol, location) as ClassicType)
      }
      return toType(classic('getTypeAtLocation')(location) as ClassicType)
    },
    getTypeOfSymbol: (symbol) =>
      toType(classic('getTypeOfSymbol')(fromSymbol(symbol)) as ClassicType),
    getTypeOfSymbolAtLocation: (symbol, location) =>
      toType(
        classic('getTypeOfSymbolAtLocation')(fromSymbol(symbol), fromNode(location)) as ClassicType,
      ),
    getDeclaredTypeOfSymbol: (symbol) =>
      toType(classic('getDeclaredTypeOfSymbol')(fromSymbol(symbol)) as ClassicType),
    getTypeFromTypeNode: (node) =>
      toType(classic('getTypeFromTypeNode')(fromNode(node)) as ClassicType),
    getContextualType: (node) => toOptionalType(classic('getContextualType')(fromNode(node))),
    getShorthandAssignmentValueSymbol: (node) =>
      toOptionalSymbol(classic('getShorthandAssignmentValueSymbol')(fromNode(node))),
    getExportSpecifierLocalTargetSymbol: (node) =>
      toOptionalSymbol(classic('getExportSpecifierLocalTargetSymbol')(fromNode(node))),
    getAliasedSymbol: (symbol) =>
      toSymbol(classic('getAliasedSymbol')(fromSymbol(symbol)) as ClassicSymbol),
    getImmediateAliasedSymbol: (symbol) =>
      toOptionalSymbol(classic('getImmediateAliasedSymbol')(fromSymbol(symbol))),
    getExportSymbolOfSymbol: (symbol) =>
      toSymbol(classic('getExportSymbolOfSymbol')(fromSymbol(symbol)) as ClassicSymbol),
    getExportsOfModule: (symbol) =>
      (classic('getExportsOfModule')(fromSymbol(symbol)) as readonly ClassicSymbol[]).map(toSymbol),
    getRootSymbols: (symbol) =>
      (classic('getRootSymbols')(fromSymbol(symbol)) as readonly ClassicSymbol[]).map(toSymbol),
    getFullyQualifiedName: (symbol) =>
      classic('getFullyQualifiedName')(fromSymbol(symbol)) as string,
    getSymbolsInScope: (location, meaning) =>
      (
        classic('getSymbolsInScope')(
          fromNode(location),
          toClassicSymbolFlags(meaning),
        ) as readonly ClassicSymbol[]
      ).map(toSymbol),
    // The classic checker takes the location before the meaning.
    resolveName: (name, meaning, location, excludeGlobals = false) =>
      toOptionalSymbol(
        classic('resolveName')(
          name,
          fromNode(location),
          toClassicSymbolFlags(meaning),
          excludeGlobals,
        ),
      ),
    getPropertiesOfType: (type) =>
      (classic('getPropertiesOfType')(fromType(type)) as readonly ClassicSymbol[]).map(toSymbol),
    getPropertyOfType: (type, name) =>
      toOptionalSymbol(classic('getPropertyOfType')(fromType(type), name)),
    getTypeOfPropertyOfType: (type, propertyName) =>
      toOptionalType(classic('getTypeOfPropertyOfType')(fromType(type), propertyName)),
    getIndexInfosOfType: (type) =>
      (classic('getIndexInfosOfType')(fromType(type)) as readonly ClassicIndexInfo[]).map(
        toIndexInfo,
      ),
    getIndexTypeOfType: (type, kind) =>
      toOptionalType(classic('getIndexTypeOfType')(fromType(type), kind)),
    getSignaturesOfType: (type, kind) =>
      (classic('getSignaturesOfType')(fromType(type), kind) as readonly ClassicSignature[]).map(
        toSignature,
      ),
    getResolvedSignature: (node) =>
      toSignature(classic('getResolvedSignature')(fromNode(node)) as ClassicSignature),
    getSignatureFromDeclaration: (node) =>
      toSignature(classic('getSignatureFromDeclaration')(fromNode(node)) as ClassicSignature),
    getReturnTypeOfSignature: (signature) =>
      toType(classic('getReturnTypeOfSignature')(fromSignature(signature)) as ClassicType),
    getTypePredicateOfSignature: (signature) => {
      const predicate = classic('getTypePredicateOfSignature')(fromSignature(signature))
      return predicate === undefined
        ? undefined
        : toTypePredicate(predicate as ClassicTypePredicate)
    },
    getBaseTypes: (type) => {
      const classicType = fromType(type)
      return classicType.isClassOrInterface() ? toTypes(classic('getBaseTypes')(classicType)) : []
    },
    getApparentType: (type) => toType(classic('getApparentType')(fromType(type)) as ClassicType),
    getBaseTypeOfLiteralType: (type) =>
      toType(classic('getBaseTypeOfLiteralType')(fromType(type)) as ClassicType),
    getNonNullableType: (type) =>
      toType(classic('getNonNullableType')(fromType(type)) as ClassicType),
    getWidenedType: (type) => toType(classic('getWidenedType')(fromType(type)) as ClassicType),
    getAwaitedType: (type) => toOptionalType(classic('getAwaitedType')(fromType(type))),
    getBaseConstraintOfType: (type) =>
      toOptionalType(classic('getBaseConstraintOfType')(fromType(type))),
    getTypeArguments: (type) => toTypes(classic('getTypeArguments')(fromType(type))),
    isTypeAssignableTo: (source, target) =>
      classic('isTypeAssignableTo')(fromType(source), fromType(target)) as boolean,
    isArrayType: (type) => classic('isArrayType')(fromType(type)) as boolean,
    isTupleType: (type) => classic('isTupleType')(fromType(type)) as boolean,
    isArrayLikeType: (type) => classic('isArrayLikeType')(fromType(type)) as boolean,
    isOptionalParameter: (node) => classic('isOptionalParameter')(fromNode(node)) as boolean,
    isValidPropertyAccess: (node, propertyName) =>
      classic('isValidPropertyAccess')(fromNode(node), propertyName) as boolean,
    isImplementationOfOverload: (node) =>
      classic('isImplementationOfOverload')(fromNode(node)) as boolean,
    isUnknownSymbol: (symbol) => classic('isUnknownSymbol')(fromSymbol(symbol)) as boolean,
    isUndefinedSymbol: (symbol) => classic('isUndefinedSymbol')(fromSymbol(symbol)) as boolean,
    isArgumentsSymbol: (symbol) => classic('isArgumentsSymbol')(fromSymbol(symbol)) as boolean,
    getConstantValue: (node) =>
      classic('getConstantValue')(fromNode(node)) as string | number | undefined,
    getDocumentationCommentOfSymbol: (symbol) =>
      ts.displayPartsToString(fromSymbol(symbol).getDocumentationComment(checker)),
    getAnyType: typeGetter('getAnyType'),
    getStringType: typeGetter('getStringType'),
    getNumberType: typeGetter('getNumberType'),
    getBooleanType: typeGetter('getBooleanType'),
    getVoidType: typeGetter('getVoidType'),
    getUndefinedType: typeGetter('getUndefinedType'),
    getNullType: typeGetter('getNullType'),
    getNeverType: typeGetter('getNeverType'),
    getUnknownType: typeGetter('getUnknownType'),
    getBigIntType: typeGetter('getBigIntType'),
    getESSymbolType: typeGetter('getESSymbolType'),
    getNonPrimitiveType: typeGetter('getNonPrimitiveType'),
    getTrueType: typeGetter('getTrueType'),
    getFalseType: typeGetter('getFalseType'),
    getStringLiteralType: (value) => toType(classic('getStringLiteralType')(value) as ClassicType),
    getNumberLiteralType: (value) => toType(classic('getNumberLiteralType')(value) as ClassicType),
    typeToString: (type, enclosingDeclaration, flags) =>
      classic('typeToString')(
        fromType(type),
        fromNode(enclosingDeclaration),
        flags === undefined ? undefined : toClassicTypeFormatFlags(flags),
      ) as string,
    symbolToString: (symbol, enclosingDeclaration, meaning, flags) =>
      classic('symbolToString')(
        fromSymbol(symbol),
        fromNode(enclosingDeclaration),
        meaning === undefined ? undefined : toClassicSymbolFlags(meaning),
        flags === undefined ? undefined : toClassicSymbolFormatFlags(flags),
      ) as string,
    signatureToString: (signature, enclosingDeclaration, flags) =>
      classic('signatureToString')(
        fromSignature(signature),
        fromNode(enclosingDeclaration),
        flags === undefined ? undefined : toClassicTypeFormatFlags(flags),
      ) as string,
  }
  return wrapped
}

/** How a classic checker provides a method of 7.1's checker. */
export const classicCheckerCapability = (
  checker: ClassicTypeChecker,
  method: CheckerMethod,
): Capability => {
  // Rendered from the symbol's documentation parts, which every version has.
  if (method === 'getDocumentationCommentOfSymbol') return 'emulated'
  return typeof checker[method] === 'function' ? 'native' : 'unavailable'
}
