/**
 * TypeScript AST-based module reference scanner for architecture boundary enforcement (audit m3).
 *
 * Uses `ts.createSourceFile` (syntax-only, no type checker) so scanning is deterministic, fast,
 * immune to comment/string false positives, and handles every JS/TS import and require form:
 * - Static ESM `import` / `export ... from` (with or without spaces, comments, type-only)
 * - TypeScript `import x = require(...)` and `import('...').Type` type queries
 * - Dynamic `import(...)` with string literals, template literals, constant concatenations, or
 *   dynamic/computed expressions
 * - `require(...)`, `require.resolve(...)`, `require.resolve.paths(...)`
 * - `createRequire(...)` from `node:module` / `module` (direct, aliased, namespace, destructured)
 * - `import.meta.resolve(...)`
 */
import { extname } from 'node:path'
import ts from 'typescript'

export type ModuleRefForm =
  | 'import'
  | 'export'
  | 'import='
  | 'import-type'
  | 'import()'
  | 'require'
  | 'require.resolve'
  | 'createRequire'
  | 'import.meta.resolve'

export interface StaticModuleRef {
  readonly kind: 'static'
  readonly form: ModuleRefForm
  readonly specifier: string
}

export interface DynamicModuleRef {
  readonly kind: 'dynamic'
  readonly form: Exclude<ModuleRefForm, 'import' | 'export' | 'import=' | 'import-type'>
  readonly staticPrefix?: string
  readonly raw: string
}

export type ModuleRef = StaticModuleRef | DynamicModuleRef

type EvalResult =
  | { readonly kind: 'static'; readonly value: string }
  | { readonly kind: 'dynamic'; readonly staticPrefix?: string }

function scriptKindFor(filePath: string): ts.ScriptKind {
  switch (extname(filePath).toLowerCase()) {
    case '.tsx': return ts.ScriptKind.TSX
    case '.jsx': return ts.ScriptKind.JSX
    case '.js':
    case '.mjs':
    case '.cjs': return ts.ScriptKind.JS
    default: return ts.ScriptKind.TS
  }
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (true) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression
    else if (ts.isAsExpression(cur)) cur = cur.expression
    else if (ts.isSatisfiesExpression(cur)) cur = cur.expression
    else if (ts.isTypeAssertionExpression(cur)) cur = cur.expression
    else if (ts.isNonNullExpression(cur)) cur = cur.expression
    else return cur
  }
}

function evaluateStringExpr(expr: ts.Expression, constStrings: ReadonlyMap<string, string>): EvalResult {
  const node = unwrapExpr(expr)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { kind: 'static', value: node.text }
  }
  if (ts.isIdentifier(node)) {
    const known = constStrings.get(node.text)
    if (known !== undefined) return { kind: 'static', value: known }
    return { kind: 'dynamic' }
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evaluateStringExpr(node.left, constStrings)
    const right = evaluateStringExpr(node.right, constStrings)
    if (left.kind === 'static' && right.kind === 'static') {
      return { kind: 'static', value: left.value + right.value }
    }
    if (left.kind === 'static') return { kind: 'dynamic', staticPrefix: left.value }
    return left.staticPrefix !== undefined ? { kind: 'dynamic', staticPrefix: left.staticPrefix } : { kind: 'dynamic' }
  }
  if (ts.isTemplateExpression(node)) {
    let prefix = node.head.text
    let allStatic = true
    for (const span of node.templateSpans) {
      const part = evaluateStringExpr(span.expression, constStrings)
      if (allStatic && part.kind === 'static') {
        prefix += part.value + span.literal.text
      } else {
        if (allStatic && part.kind === 'dynamic' && part.staticPrefix !== undefined) {
          prefix += part.staticPrefix
        }
        allStatic = false
      }
    }
    if (allStatic) return { kind: 'static', value: prefix }
    return prefix.length > 0 ? { kind: 'dynamic', staticPrefix: prefix } : { kind: 'dynamic' }
  }
  return { kind: 'dynamic' }
}

function addTo(set: Set<string>, value: string): boolean {
  if (set.has(value)) return false
  set.add(value)
  return true
}

/** Collects uniquely-named `const` string bindings so `const m = '...'; import(m)` resolves statically. */
function collectConstStrings(sf: ts.SourceFile): Map<string, string> {
  const declCounts = new Map<string, number>()
  const constDecls: Array<{ name: string; init: ts.Expression }> = []

  const bump = (name: string) => declCounts.set(name, (declCounts.get(name) ?? 0) + 1)

  function countNode(node: ts.Node) {
    if (ts.isVariableDeclarationList(node)) {
      const isConst = (node.flags & ts.NodeFlags.Const) !== 0
      for (const decl of node.declarations) {
        if (ts.isIdentifier(decl.name)) {
          bump(decl.name.text)
          if (isConst && decl.initializer) constDecls.push({ name: decl.name.text, init: decl.initializer })
        }
      }
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      bump(node.name.text)
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) {
      bump(node.name.text)
    } else if (ts.isImportClause(node) && node.name) {
      bump(node.name.text)
    } else if (ts.isImportSpecifier(node)) {
      bump(node.name.text)
    } else if (ts.isNamespaceImport(node)) {
      bump(node.name.text)
    }
    ts.forEachChild(node, countNode)
  }
  countNode(sf)

  const resolved = new Map<string, string>()
  let changed = true
  while (changed) {
    changed = false
    for (const { name, init } of constDecls) {
      if (declCounts.get(name) !== 1 || resolved.has(name)) continue
      const ev = evaluateStringExpr(init, resolved)
      if (ev.kind === 'static') {
        resolved.set(name, ev.value)
        changed = true
      }
    }
  }
  return resolved
}

function isModuleBuiltin(specifier: string): boolean {
  return specifier === 'node:module' || specifier === 'module'
}

function getPropertyAccessName(node: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
    return node.argumentExpression.text
  }
  return undefined
}

function getPropertyAccessObject(node: ts.Expression): ts.Expression | undefined {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return node.expression
  return undefined
}

interface RequireBindings {
  readonly moduleNamespaces: Set<string>
  readonly createRequireFns: Set<string>
  readonly requireFns: Set<string>
  readonly resolveFns: Set<string>
}

function isNodeModuleLoadExpr(expr: ts.Expression, constStrings: ReadonlyMap<string, string>): boolean {
  let node = unwrapExpr(expr)
  if (ts.isAwaitExpression(node)) node = unwrapExpr(node.expression)
  if (!ts.isCallExpression(node) || node.arguments.length < 1) return false
  const firstArg = node.arguments[0]
  if (!firstArg) return false
  const ev = evaluateStringExpr(firstArg, constStrings)
  if (ev.kind !== 'static' || !isModuleBuiltin(ev.value)) return false
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) return true
  if (ts.isIdentifier(node.expression) && node.expression.text === 'require') return true
  return false
}

function isCreateRequireCall(
  expr: ts.Expression,
  createRequireFns: ReadonlySet<string>,
  moduleNamespaces: ReadonlySet<string>,
  constStrings: ReadonlyMap<string, string>,
): boolean {
  const node = unwrapExpr(expr)
  if (!ts.isCallExpression(node)) return false
  const callee = unwrapExpr(node.expression)
  if (ts.isIdentifier(callee) && createRequireFns.has(callee.text)) return true
  const propName = getPropertyAccessName(callee)
  const propObj = getPropertyAccessObject(callee)
  if (propName === 'createRequire' && propObj) {
    const obj = unwrapExpr(propObj)
    if (ts.isIdentifier(obj) && (moduleNamespaces.has(obj.text) || obj.text === 'module')) return true
    if (isNodeModuleLoadExpr(obj, constStrings)) return true
  }
  return false
}

function collectRequireBindings(sf: ts.SourceFile, constStrings: ReadonlyMap<string, string>): RequireBindings {
  const moduleNamespaces = new Set<string>()
  const createRequireFns = new Set<string>(['createRequire'])
  const requireFns = new Set<string>(['require'])
  const resolveFns = new Set<string>()

  // Pass 1: static imports from 'node:module' / 'module'
  function collectImports(node: ts.Node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && isModuleBuiltin(node.moduleSpecifier.text)) {
      const clause = node.importClause
      if (clause?.name) moduleNamespaces.add(clause.name.text)
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          moduleNamespaces.add(clause.namedBindings.name.text)
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const imported = el.propertyName ? el.propertyName.text : el.name.text
            if (imported === 'createRequire') createRequireFns.add(el.name.text)
          }
        }
      }
    }
    ts.forEachChild(node, collectImports)
  }
  collectImports(sf)

  // Pass 2: fixed-point over variable declarations for aliased createRequire, require, and resolve
  const varDecls: ts.VariableDeclaration[] = []
  function collectVarDecls(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.initializer) varDecls.push(node)
    ts.forEachChild(node, collectVarDecls)
  }
  collectVarDecls(sf)

  let changed = true
  while (changed) {
    changed = false
    for (const decl of varDecls) {
      if (!decl.initializer) continue
      const init = unwrapExpr(decl.initializer)

      // const m = await import('node:module') / require('node:module')
      if (isNodeModuleLoadExpr(init, constStrings)) {
        if (ts.isIdentifier(decl.name)) {
          if (addTo(moduleNamespaces, decl.name.text)) changed = true
        } else if (ts.isObjectBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            const prop = el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : ts.isIdentifier(el.name) ? el.name.text : undefined
            if (prop === 'createRequire' && ts.isIdentifier(el.name)) {
              if (addTo(createRequireFns, el.name.text)) changed = true
            }
          }
        }
      }

      // const mk = mod.createRequire / const { createRequire: mk } = mod
      if (ts.isIdentifier(init) && moduleNamespaces.has(init.text) && ts.isObjectBindingPattern(decl.name)) {
        for (const el of decl.name.elements) {
          const prop = el.propertyName && ts.isIdentifier(el.propertyName)
            ? el.propertyName.text
            : ts.isIdentifier(el.name) ? el.name.text : undefined
          if (prop === 'createRequire' && ts.isIdentifier(el.name)) {
            if (addTo(createRequireFns, el.name.text)) changed = true
          }
        }
      }
      if (getPropertyAccessName(init) === 'createRequire') {
        const obj = getPropertyAccessObject(init)
        if (obj && ts.isIdentifier(unwrapExpr(obj)) && moduleNamespaces.has((unwrapExpr(obj) as ts.Identifier).text)) {
          if (ts.isIdentifier(decl.name) && addTo(createRequireFns, decl.name.text)) changed = true
        }
      }
      if (ts.isIdentifier(init) && createRequireFns.has(init.text) && ts.isIdentifier(decl.name)) {
        if (addTo(createRequireFns, decl.name.text)) changed = true
      }

      // const req = createRequire(...) / const { resolve } = createRequire(...)
      if (isCreateRequireCall(init, createRequireFns, moduleNamespaces, constStrings)) {
        if (ts.isIdentifier(decl.name)) {
          if (addTo(requireFns, decl.name.text)) changed = true
        } else if (ts.isObjectBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            const prop = el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : ts.isIdentifier(el.name) ? el.name.text : undefined
            if (prop === 'resolve' && ts.isIdentifier(el.name)) {
              if (addTo(resolveFns, el.name.text)) changed = true
            }
          }
        }
      }

      // const r2 = req / const { resolve: res } = req
      if (ts.isIdentifier(init) && requireFns.has(init.text)) {
        if (ts.isIdentifier(decl.name)) {
          if (addTo(requireFns, decl.name.text)) changed = true
        } else if (ts.isObjectBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            const prop = el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : ts.isIdentifier(el.name) ? el.name.text : undefined
            if (prop === 'resolve' && ts.isIdentifier(el.name)) {
              if (addTo(resolveFns, el.name.text)) changed = true
            }
          }
        }
      }

      // const res = req.resolve
      if (getPropertyAccessName(init) === 'resolve') {
        const obj = getPropertyAccessObject(init)
        if (obj) {
          const u = unwrapExpr(obj)
          if (
            (ts.isIdentifier(u) && requireFns.has(u.text)) ||
            isCreateRequireCall(u, createRequireFns, moduleNamespaces, constStrings)
          ) {
            if (ts.isIdentifier(decl.name) && addTo(resolveFns, decl.name.text)) changed = true
          }
        }
      }
    }
  }

  return { moduleNamespaces, createRequireFns, requireFns, resolveFns }
}

/** Extracts every module reference (static or dynamic) from JS/TS source text. */
export function extractModuleReferences(sourceText: string, filePath = 'source.ts'): ModuleRef[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, false, scriptKindFor(filePath))
  const refs: ModuleRef[] = []
  const callNodes: ts.CallExpression[] = []

  function collectStaticAndCalls(node: ts.Node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      refs.push({ kind: 'static', form: 'import', specifier: node.moduleSpecifier.text })
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      refs.push({ kind: 'static', form: 'export', specifier: node.moduleSpecifier.text })
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      refs.push({ kind: 'static', form: 'import=', specifier: node.moduleReference.expression.text })
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const lit = node.argument.literal
      if (ts.isStringLiteral(lit) || ts.isNoSubstitutionTemplateLiteral(lit)) {
        refs.push({ kind: 'static', form: 'import-type', specifier: lit.text })
      }
    } else if (ts.isCallExpression(node)) {
      callNodes.push(node)
    }
    ts.forEachChild(node, collectStaticAndCalls)
  }
  collectStaticAndCalls(sf)

  if (callNodes.length === 0) return refs

  const constStrings = collectConstStrings(sf)
  const { moduleNamespaces, createRequireFns, requireFns, resolveFns } = collectRequireBindings(sf, constStrings)

  const recordArg = (
    form: Exclude<ModuleRefForm, 'import' | 'export' | 'import=' | 'import-type'>,
    arg: ts.Expression | undefined,
  ) => {
    if (!arg) return
    const ev = evaluateStringExpr(arg, constStrings)
    if (ev.kind === 'static') {
      refs.push({ kind: 'static', form, specifier: ev.value })
    } else {
      refs.push({
        kind: 'dynamic',
        form,
        ...(ev.staticPrefix !== undefined ? { staticPrefix: ev.staticPrefix } : {}),
        raw: arg.getText(sf),
      })
    }
  }

  for (const node of callNodes) {
    const callee = unwrapExpr(node.expression)
    const firstArg = node.arguments[0]

    if (callee.kind === ts.SyntaxKind.ImportKeyword) {
      recordArg('import()', firstArg)
    } else if (isCreateRequireCall(callee, createRequireFns, moduleNamespaces, constStrings)) {
      recordArg('createRequire', firstArg)
    } else if (ts.isIdentifier(callee) && requireFns.has(callee.text)) {
      recordArg(callee.text === 'require' ? 'require' : 'createRequire', firstArg)
    } else if (ts.isIdentifier(callee) && resolveFns.has(callee.text)) {
      recordArg('require.resolve', firstArg)
    } else {
      const propName = getPropertyAccessName(callee)
      const propObj = getPropertyAccessObject(callee)
      if (propName && propObj) {
        const obj = unwrapExpr(propObj)
        if (propName === 'resolve') {
          if (ts.isMetaProperty(obj) && obj.keywordToken === ts.SyntaxKind.ImportKeyword) {
            recordArg('import.meta.resolve', firstArg)
          } else if (ts.isIdentifier(obj) && requireFns.has(obj.text)) {
            recordArg('require.resolve', firstArg)
          } else if (isCreateRequireCall(obj, createRequireFns, moduleNamespaces, constStrings)) {
            recordArg('require.resolve', firstArg)
          }
        } else if (propName === 'paths' && getPropertyAccessName(obj) === 'resolve') {
          const grandObj = getPropertyAccessObject(obj)
          if (grandObj) {
            const gu = unwrapExpr(grandObj)
            if (
              (ts.isIdentifier(gu) && requireFns.has(gu.text)) ||
              isCreateRequireCall(gu, createRequireFns, moduleNamespaces, constStrings)
            ) {
              recordArg('require.resolve', firstArg)
            }
          }
        }
      }
    }
  }

  return refs
}
