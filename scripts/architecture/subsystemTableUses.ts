import * as ts from "typescript/ast";
import type { Program } from "typescript/async";
import {
  elementKey,
  isDrizzleSchemaOption,
  literalKey,
  readTableCatalog,
  type TableCatalog,
} from "./subsystemTableCatalog";

// Raw SQL names a table after these keywords; the SDK writes them upper case,
// so prose in strings and comments does not match.
const rawSqlWritePattern =
  /\b(?:INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+["`]?([a-z][a-z0-9_]*)\b/g;
const rawSqlReadPattern = /\b(?:FROM|JOIN)\s+["`]?([a-z][a-z0-9_]*)\b/g;
// Drizzle calls that only read the table passed to them, or write it.
const readCalls = new Set([
  "crossJoin",
  "from",
  "fullJoin",
  "innerJoin",
  "leftJoin",
  "rightJoin",
]);
const writeCalls = new Set(["delete", "insert", "update"]);

export type TableAccess = "read" | "write";

/** A production file reaching a declared table outside a schema module. */
export interface SubsystemTableUse {
  access: TableAccess;
  from: string;
  table: string;
}

function strongerAccess(
  a: TableAccess | undefined,
  b: TableAccess,
): TableAccess {
  return a === "write" || b === "write" ? "write" : "read";
}

/**
 * How code uses a table reference: a column read, a `from` or join, or a
 * `typeof` reads it; `insert`, `update`, and `delete` write it. Anything else,
 * such as passing the table to a helper or listing it for a loop, counts as a
 * write, so an indirect write cannot pass as a read.
 */
export function referenceAccess(node: ts.Node): TableAccess {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    return "read";
  }
  // `typeof table` and `typeof table.$inferSelect` are types, not data access.
  if (
    ts.isTypeQueryNode(parent) ||
    (ts.isQualifiedName(parent) && parent.left === node)
  ) {
    return "read";
  }
  if (
    ts.isCallExpression(parent) &&
    parent.arguments.some((argument) => argument === node) &&
    ts.isPropertyAccessExpression(parent.expression)
  ) {
    const call = parent.expression.name.text;
    if (readCalls.has(call)) return "read";
    if (writeCalls.has(call)) return "write";
  }
  return "write";
}

/** The tables raw SQL in the file's strings and templates reads or writes. */
export function rawSqlTableAccess(
  source: ts.SourceFile,
): Map<string, TableAccess> {
  const access = new Map<string, TableAccess>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      for (const [pattern, kind] of [
        [rawSqlReadPattern, "read"],
        [rawSqlWritePattern, "write"],
      ] as const) {
        for (const match of node.text.matchAll(pattern)) {
          const name = match[1];
          if (name !== undefined) {
            access.set(name, strongerAccess(access.get(name), kind));
          }
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(source);
  return access;
}

/** Names that declare, rather than refer to, a binding or property. */
function isDeclaredName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isNamespaceExport(parent) ||
    (ts.isBindingElement(parent) && parent.propertyName === node) ||
    ((ts.isVariableDeclaration(parent) ||
      ts.isParameterDeclaration(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignatureDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
      parent.name === node) ||
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isQualifiedName(parent) && parent.right === node)
  );
}

/** The expression a value stands in, past parentheses and type assertions. */
function outermost(node: ts.Expression): ts.Expression {
  const parent = node.parent;
  return (ts.isParenthesizedExpression(parent) ||
    ts.isAsExpression(parent) ||
    ts.isSatisfiesExpression(parent) ||
    ts.isNonNullExpression(parent) ||
    ts.isTypeAssertion(parent)) &&
    parent.expression === node
    ? outermost(parent)
    : node;
}

/**
 * A declaration of one name, a variable or a parameter's default, only says
 * what the name stands for; the name's references are the uses.
 */
function isAliasInitializer(value: ts.Expression): boolean {
  const node = outermost(value);
  const parent = node.parent;
  return (
    (ts.isVariableDeclaration(parent) || ts.isParameterDeclaration(parent)) &&
    parent.initializer === node &&
    ts.isIdentifier(parent.name)
  );
}

/** The value a declaration destructures, as in `const { id } = documents`. */
function isDestructuredSource(value: ts.Expression): boolean {
  const node = outermost(value);
  const parent = node.parent;
  return (
    (ts.isVariableDeclaration(parent) || ts.isParameterDeclaration(parent)) &&
    parent.initializer === node &&
    !ts.isIdentifier(parent.name)
  );
}

function writesOf(tables: readonly string[]): [string, TableAccess][] {
  return tables.map((table) => [table, "write"]);
}

/**
 * Drizzle's relational API only reads: one table by key, or, when the key is
 * computed or the query object is passed along, every table its type serves,
 * or every table at all when its type is unknown.
 */
async function relationalUses(
  catalog: TableCatalog,
  owner: ts.Expression | ts.BindingPattern,
  key: string | undefined,
): Promise<[string, TableAccess][]> {
  const served = (await catalog.resolver.propertyNames(owner)).filter((name) =>
    catalog.tablesByQueryKey.has(name),
  );
  const keys =
    key !== undefined
      ? [key]
      : served.length > 0
        ? served
        : [...catalog.tablesByQueryKey.keys()];
  return [
    ...new Set(
      keys.flatMap((name) => [...(catalog.tablesByQueryKey.get(name) ?? [])]),
    ),
  ].map((table) => [table, "read"] as [string, TableAccess]);
}

async function accessUses(
  catalog: TableCatalog,
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): Promise<[string, TableAccess][]> {
  if (await catalog.resolver.isRelational(node.expression)) {
    return relationalUses(
      catalog,
      node.expression,
      ts.isPropertyAccessExpression(node)
        ? node.name.text
        : elementKey(node.argumentExpression),
    );
  }
  if (
    ts.isElementAccessExpression(node) &&
    elementKey(node.argumentExpression) === undefined
  ) {
    // `schema[name]`: any table the indexed value holds, possibly written.
    return writesOf(await catalog.resolver.typeTables(node.expression));
  }
  return isAliasInitializer(node) ? [] : valueUses(catalog, node);
}

/**
 * Whether a value leaves where its tables can be told apart: passed, returned,
 * listed, or spread, rather than read by key, aliased, re-exported, or named
 * in a type.
 */
function escapes(value: ts.Expression): boolean {
  const node = outermost(value);
  const parent = node.parent;
  return !(
    ((ts.isPropertyAccessExpression(parent) ||
      ts.isElementAccessExpression(parent)) &&
      parent.expression === node) ||
    (ts.isQualifiedName(parent) && parent.left === node) ||
    ts.isPartOfTypeNode(value) ||
    isAliasInitializer(node) ||
    ts.isTypeQueryNode(parent) ||
    ts.isExportAssignment(parent) ||
    isDrizzleSchemaOption(node)
  );
}

/**
 * A table, or a schema value whose tables all escape and may be written. A
 * destructured table has its columns read; a destructured schema value's
 * bindings are checked where they are used.
 */
async function valueUses(
  catalog: TableCatalog,
  node: ts.Expression,
): Promise<[string, TableAccess][]> {
  const table = await catalog.resolver.expression(node);
  if (isDestructuredSource(node)) {
    return table === undefined ? [] : [[table, "read"]];
  }
  if (table !== undefined) return [[table, referenceAccess(outermost(node))]];
  if (!escapes(node)) return [];
  // A query object passed along may read any table it serves, or any table at
  // all when untyped; a typed `.query` serving no table, such as a search
  // string, is not one.
  if (
    (await catalog.resolver.isRelational(node)) &&
    ((await catalog.resolver.isUntyped(node)) ||
      (await catalog.resolver.propertyNames(node)).some((key) =>
        catalog.tablesByQueryKey.has(key),
      ))
  ) {
    return relationalUses(catalog, node, undefined);
  }
  return writesOf(await catalog.resolver.typeTables(node));
}

/**
 * A key destructured from `db.query` reads its table, and one destructured by a
 * computed key may be any table of its source. A nested pattern reads the
 * columns of the table it destructures; a bound name is checked where used.
 */
async function bindingUses(
  catalog: TableCatalog,
  node: ts.BindingElement,
): Promise<[string, TableAccess][]> {
  const pattern = node.parent;
  if (node.dotDotDotToken || !ts.isObjectBindingPattern(pattern)) return [];
  const key = literalKey(node.propertyName ?? node.name);
  if (await catalog.resolver.isRelationalPattern(pattern)) {
    return relationalUses(catalog, pattern, key);
  }
  if (key === undefined) {
    return writesOf(await catalog.resolver.typeTables(pattern));
  }
  const table =
    node.name !== undefined && ts.isObjectBindingPattern(node.name)
      ? await catalog.resolver.property(pattern, key)
      : undefined;
  return table === undefined ? [] : [[table, "read"]];
}

async function nodeUses(
  catalog: TableCatalog,
  node: ts.Node,
): Promise<[string, TableAccess][]> {
  if (
    ts.isIdentifier(node) &&
    !isDeclaredName(node) &&
    !isAliasInitializer(node)
  ) {
    return valueUses(catalog, node);
  }
  if (
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node)
  ) {
    return accessUses(catalog, node);
  }
  // `typeof schema.documents.$inferSelect` reads the table it names.
  if (ts.isQualifiedName(node)) {
    const table = await catalog.resolver.qualifiedName(node);
    return table === undefined ? [] : [[table, "read"]];
  }
  return ts.isBindingElement(node) ? bindingUses(catalog, node) : [];
}

/**
 * The client SDK's local schema step registry. A step's raw SQL is written
 * against each table's shape before that step, not against the current
 * definition, and a step may backfill any table, so its raw SQL names no
 * table use. Its Drizzle references are still checked; a step must not import
 * current definitions at all.
 */
const localSchemaStepRegistryPattern =
  /(?:^|\/)data\/sqlite\/migrations\/localSchemaMigrations\.ts$/;

async function readSourceFiles(
  program: Program,
  files: readonly string[],
): Promise<(readonly [string, ts.SourceFile])[]> {
  const sources = await Promise.all(
    files.map(async (filePath) => {
      const source = await program.getSourceFile(filePath);
      return source === undefined ? [] : [[filePath, source] as const];
    }),
  );
  return sources.flat();
}

/** A tree's nodes in source order, for visitors that await the checker. */
function descendants(root: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    nodes.push(node);
    node.forEachChild(visit);
  };
  visit(root);
  return nodes;
}

async function fileTableUses(
  catalog: TableCatalog,
  from: string,
  source: ts.SourceFile,
): Promise<SubsystemTableUse[]> {
  const access = new Map<string, TableAccess>();
  const add = (table: string, kind: TableAccess) =>
    access.set(table, strongerAccess(access.get(table), kind));
  for (const node of descendants(source)) {
    for (const [table, kind] of await nodeUses(catalog, node)) {
      add(table, kind);
    }
  }
  const rawSql = localSchemaStepRegistryPattern.test(from)
    ? new Map<string, TableAccess>()
    : rawSqlTableAccess(source);
  for (const [sqlName, kind] of rawSql) {
    const table = catalog.tablesBySqlName.get(sqlName);
    if (table !== undefined) add(table, kind);
  }
  return [...access].map(([table, kind]) => ({ access: kind, from, table }));
}

/**
 * Table uses in production files outside schema modules. The type checker
 * resolves each reference to the table it stands for, through imports,
 * re-exports, aliases, destructuring, and dynamic imports, so a re-export is
 * not itself a use: each table is checked where it is read or written.
 */
export async function findTableUsesInProgram(
  program: Program,
  files: readonly string[],
): Promise<{ declaredTables: string[]; uses: SubsystemTableUse[] }> {
  const sources = await readSourceFiles(program, files);
  const catalog = await readTableCatalog(program, sources);
  const uses: SubsystemTableUse[] = [];
  for (const [from, source] of sources) {
    if (!catalog.isSchemaModule(from)) {
      uses.push(...(await fileTableUses(catalog, from, source)));
    }
  }
  return { declaredTables: [...catalog.declaredTables], uses };
}
