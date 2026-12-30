import { existsSync, readdirSync, readFileSync, renameSync, rmSync, copyFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NodeFlags,
  ScriptKind,
  ScriptTarget,
  SyntaxKind,
  createSourceFile,
  forEachChild,
  isBinaryExpression,
  isBlock,
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isFunctionLike,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isModuleBlock,
  isParenthesizedExpression,
  isSourceFile,
  isStringLiteralLike,
  isTemplateExpression,
  isVariableStatement,
} from 'typescript';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(desktopRoot, 'dist');
const preloadSource = join(desktopRoot, 'src', 'preload.cjs');
const preloadTarget = join(dist, 'preload.cjs');

if (!existsSync(join(dist, 'main.js'))) {
  throw new Error('build failed: dist/main.js was not emitted by tsc');
}
if (!existsSync(preloadSource)) {
  throw new Error('build failed: src/preload.cjs is missing');
}

// Remove test artefacts emitted by `tsc -p tsconfig.json` (tests are excluded from shipping).
for (const entry of readdirSync(dist)) {
  if (/\.test\.(?:js|js\.map|d\.ts|d\.ts\.map)$/u.test(entry)) {
    rmSync(join(dist, entry), { force: true });
  }
}

copyFileSync(preloadSource, preloadTarget);

const preloadCode = readFileSync(preloadTarget, 'utf8');
if (/^\s*(?:import|export)\s/mu.test(preloadCode)) {
  throw new Error('build failed: dist/preload.cjs contains ESM import/export syntax');
}
const requiredModules = [...preloadCode.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gu)].map(
  (match) => match[1],
);
if (requiredModules.length === 0 || requiredModules.some((name) => name !== 'electron')) {
  throw new Error(
    `build failed: dist/preload.cjs may only require 'electron', found ${JSON.stringify(requiredModules)}`,
  );
}

// Packaged builds ship only the bundled control-plane server + resources; the desktop
// dist/**/*.js must never import a workspace `@secondloop/*` package at runtime.
const FORBIDDEN_SCOPE = '@secondloop/';

function collectJsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectJsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.map')) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

// Static evaluation covers string literals, string concatenation, template literals with no
// dynamic parts, and simple same-scope `const` string bindings. Fully dynamic runtime
// expressions (e.g. `require(getName())` or template interpolation of a runtime value) cannot
// be proven statically by this build-time guard; keep module specifiers statically analyzable.
function evaluateStaticString(node, scopeEnv) {
  if (node === undefined) return undefined;
  if (isStringLiteralLike(node)) return node.text;
  if (isParenthesizedExpression(node)) return evaluateStaticString(node.expression, scopeEnv);
  if (isTemplateExpression(node)) {
    let result = node.head.text;
    for (const span of node.templateSpans) {
      const expressionValue = evaluateStaticString(span.expression, scopeEnv);
      if (expressionValue === undefined) return undefined;
      result += expressionValue + span.literal.text;
    }
    return result;
  }
  if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.PlusToken) {
    const left = evaluateStaticString(node.left, scopeEnv);
    if (left === undefined) return undefined;
    const right = evaluateStaticString(node.right, scopeEnv);
    if (right === undefined) return undefined;
    return left + right;
  }
  if (isIdentifier(node)) {
    const value = scopeEnv.get(node.text);
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

function collectConstStringBindings(statements, scopeEnv) {
  for (const statement of statements) {
    if (!isVariableStatement(statement)) continue;
    const declarationList = statement.declarationList;
    if ((declarationList.flags & NodeFlags.Const) === 0) continue;
    for (const declaration of declarationList.declarations) {
      if (!isIdentifier(declaration.name)) continue;
      const name = declaration.name.text;
      // Shadow any outer binding first so an unresolvable initializer never inherits it.
      scopeEnv.set(name, undefined);
      const value =
        declaration.initializer === undefined
          ? undefined
          : evaluateStaticString(declaration.initializer, scopeEnv);
      scopeEnv.set(name, value);
    }
  }
}

function findForbiddenModuleReferences(sourceFile) {
  const hits = [];
  const checkSpecifier = (node, specifier) => {
    if (typeof specifier !== 'string' || !specifier.startsWith(FORBIDDEN_SCOPE)) return;
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    );
    hits.push({ line: line + 1, column: character + 1, specifier });
  };

  const visit = (node, parentEnv) => {
    let scopeEnv = parentEnv;
    if (isSourceFile(node) || isBlock(node) || isModuleBlock(node)) {
      scopeEnv = new Map(parentEnv);
      collectConstStringBindings(node.statements, scopeEnv);
    } else if (isFunctionLike(node)) {
      scopeEnv = new Map(parentEnv);
      for (const parameter of node.parameters ?? []) {
        if (isIdentifier(parameter.name)) scopeEnv.set(parameter.name.text, undefined);
      }
    }

    if (isImportDeclaration(node) && node.moduleSpecifier !== undefined) {
      checkSpecifier(node, evaluateStaticString(node.moduleSpecifier, scopeEnv));
    } else if (isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      checkSpecifier(node, evaluateStaticString(node.moduleSpecifier, scopeEnv));
    } else if (
      isImportEqualsDeclaration(node) &&
      isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression !== undefined
    ) {
      checkSpecifier(
        node,
        evaluateStaticString(node.moduleReference.expression, scopeEnv),
      );
    } else if (isCallExpression(node)) {
      const callee = node.expression;
      const isRequireCall = callee.kind === SyntaxKind.Identifier && callee.text === 'require';
      const isDynamicImport = callee.kind === SyntaxKind.ImportKeyword;
      if ((isRequireCall || isDynamicImport) && node.arguments.length > 0) {
        checkSpecifier(node, evaluateStaticString(node.arguments[0], scopeEnv));
      }
    }
    forEachChild(node, (child) => visit(child, scopeEnv));
  };

  visit(sourceFile, new Map());
  return hits;
}

const forbiddenHits = [];
for (const file of collectJsFiles(dist)) {
  const relativePath = relative(desktopRoot, file).split('\\').join('/');
  const sourceFile = createSourceFile(
    relativePath,
    readFileSync(file, 'utf8'),
    ScriptTarget.Latest,
    true,
    ScriptKind.JS,
  );
  for (const hit of findForbiddenModuleReferences(sourceFile)) {
    forbiddenHits.push(`${relativePath}:${String(hit.line)}:${String(hit.column)} ${hit.specifier}`);
  }
}
if (forbiddenHits.length > 0) {
  console.error(
    'build failed: desktop dist contains runtime imports of @secondloop/* packages:\n' +
      forbiddenHits.map((hit) => `  ${hit}`).join('\n'),
  );
  process.exit(1);
}

console.log('desktop build finalized: dist/main.js + dist/preload.cjs (no @secondloop/* runtime imports)');
