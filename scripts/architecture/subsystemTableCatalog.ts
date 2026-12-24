import * as ts from "typescript/ast";
import {
  type Checker,
  type Symbol as CheckerSymbol,
  type Program,
  SymbolFlags,
  TypeFlags,
} from "typescript/async";

// Schema modules declare tables or gather them into table lists; they are the
// SQLite Runtime's catalog, not users of another subsystem's data.
const schemaDirectoryPattern = /\/sqlite\/schema\//;

function isExported(statement: ts.Statement): boolean {
  return (
    ts.canHaveModifiers(statement) &&
    (statement
      .getModifiers()
      ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
      false)
  );
}

/** Each `sqliteTable` export in the file, with the SQL name it declares. */
function declaredTables(
  source: ts.SourceFile,
): { name: ts.Identifier; sqlName: string | undefined }[] {
  return source.statements.flatMap((statement) => {
    if (!ts.isVariableStatement(statement) || !isExported(statement)) {
      return [];
    }
    return statement.declarationList.declarations.flatMap((declaration) => {
      const call = declaration.initializer;
      if (
        !ts.isIdentifier(declaration.name) ||
        call === undefined ||
        !ts.isCallExpression(call) ||
        !ts.isIdentifier(call.expression) ||
        call.expression.text !== "sqliteTable"
      ) {
        return [];
      }
      const [sqlName] = call.arguments;
      return [
        {
          name: declaration.name,
          sqlName:
            sqlName !== undefined && ts.isStringLiteral(sqlName)
              ? sqlName.text
              : undefined,
        },
      ];
    });
  });
}

function unwrap(expression: ts.Expression): ts.Expression {
  if (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isNonNullExpression(expression) ||
    ts.isTypeAssertion(expression)
  ) {
    return unwrap(expression.expression);
  }
  return expression;
}

/** The literal key a property or binding name names, if any. */
export function literalKey(
  node: ts.PropertyName | ts.BindingName | undefined,
): string | undefined {
  if (node === undefined) return undefined;
  if (
    ts.isIdentifier(node) ||
    ts.isStringLiteralLikeNode(node) ||
    ts.isNumericLiteral(node)
  ) {
    return node.text;
  }
  return ts.isComputedPropertyName(node)
    ? elementKey(node.expression)
    : undefined;
}

/** The literal key an element access or computed name indexes by, if any. */
export function elementKey(expression: ts.Expression): string | undefined {
  return ts.isStringLiteralLikeNode(expression) ||
    ts.isNumericLiteral(expression)
    ? expression.text
    : undefined;
}

export interface TableCatalog {
  readonly declaredTables: readonly string[];
  readonly isSchemaModule: (filePath: string) => boolean;
  readonly resolver: TableResolver;
  /** Every schema object key, for Drizzle's `db.query`. */
  readonly tablesByQueryKey: ReadonlyMap<string, ReadonlySet<string>>;
  readonly tablesBySqlName: ReadonlyMap<string, string>;
}

/**
 * Resolves symbols to the `sqliteTable` declarations they stand for, with the
 * type checker: imports, re-exports, aliases, scopes, and cycles resolve the
 * way the compiler resolves them. Every step resolves a symbol at most once,
 * so a chain of any length resolves and a cycle resolves to nothing. Await one
 * call before the next: a symbol still being resolved reads as a cycle.
 */
export class TableResolver {
  private readonly memo = new Map<CheckerSymbol, string | null>();
  private readonly relationalMemo = new Map<CheckerSymbol, boolean>();

  constructor(
    private readonly checker: Checker,
    private readonly tableBySymbol: ReadonlyMap<CheckerSymbol, string>,
  ) {}

  /** The table a symbol stands for, through aliases and properties. */
  async symbol(symbol: CheckerSymbol | undefined): Promise<string | undefined> {
    if (symbol === undefined) return undefined;
    const target = await this.target(symbol);
    const table = this.tableBySymbol.get(target);
    if (table !== undefined) return table;
    if (this.memo.has(target)) return this.memo.get(target) ?? undefined;
    this.memo.set(target, null);
    const handle = target.valueDeclaration ?? target.declarations[0];
    const resolved = await this.declaration(await handle?.resolve());
    this.memo.set(target, resolved ?? null);
    return resolved;
  }

  /** The table a property of an expression's or pattern's type holds. */
  async property(
    owner: ts.Expression | ts.BindingPattern,
    key: string,
  ): Promise<string | undefined> {
    const type = await this.checker.getTypeAtLocation(owner);
    return this.symbol(await type.getProperty(key));
  }

  /** The table an expression evaluates to, through aliases and properties. */
  async expression(expression: ts.Expression): Promise<string | undefined> {
    const node = unwrap(expression);
    if (ts.isIdentifier(node)) {
      return this.symbol(await this.checker.getSymbolAtLocation(node));
    }
    if (ts.isPropertyAccessExpression(node)) {
      return this.symbol(await this.checker.getSymbolAtLocation(node.name));
    }
    if (!ts.isElementAccessExpression(node)) return undefined;
    const key = elementKey(node.argumentExpression);
    return key === undefined ? undefined : this.property(node.expression, key);
  }

  /** The table a qualified name in a type, `schema.documents`, names. */
  async qualifiedName(name: ts.QualifiedName): Promise<string | undefined> {
    return this.symbol(await this.checker.getSymbolAtLocation(name.right));
  }

  /** Whether an expression is Drizzle's relational `db.query`, through aliases. */
  async isRelational(expression: ts.Expression): Promise<boolean> {
    const node = unwrap(expression);
    if (ts.isPropertyAccessExpression(node)) return node.name.text === "query";
    if (ts.isElementAccessExpression(node)) {
      return elementKey(node.argumentExpression) === "query";
    }
    const symbol = ts.isIdentifier(node)
      ? await this.checker.getSymbolAtLocation(node)
      : undefined;
    if (symbol === undefined) return false;
    const target = await this.target(symbol);
    const known = this.relationalMemo.get(target);
    if (known !== undefined) return known;
    this.relationalMemo.set(target, false);
    const relational = await this.isRelationalDeclaration(
      await target.valueDeclaration?.resolve(),
    );
    this.relationalMemo.set(target, relational);
    return relational;
  }

  /** Whether a pattern destructures Drizzle's relational `db.query`. */
  async isRelationalPattern(pattern: ts.BindingPattern): Promise<boolean> {
    const holder = pattern.parent;
    if (ts.isBindingElement(holder)) {
      return (
        !holder.dotDotDotToken &&
        literalKey(holder.propertyName ?? holder.name) === "query"
      );
    }
    return (
      (ts.isVariableDeclaration(holder) || ts.isParameterDeclaration(holder)) &&
      holder.initializer !== undefined &&
      (await this.isRelational(holder.initializer))
    );
  }

  /** Whether an expression's type is `any` or `unknown`, so any key may exist. */
  async isUntyped(expression: ts.Expression): Promise<boolean> {
    const type = await this.checker.getTypeAtLocation(expression);
    return (type.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0;
  }

  /** The property names of an expression's or pattern's type. */
  async propertyNames(
    expression: ts.Expression | ts.BindingPattern,
  ): Promise<string[]> {
    const type = await this.checker.getTypeAtLocation(expression);
    return (await type.getProperties()).map((property) => property.name);
  }

  /** Every table an expression's type exposes as a property. */
  async typeTables(
    expression: ts.Expression | ts.BindingPattern,
  ): Promise<string[]> {
    const type = await this.checker.getTypeAtLocation(expression);
    const tables = new Set<string>();
    for (const property of await type.getProperties()) {
      const table = await this.symbol(property);
      if (table !== undefined) tables.add(table);
    }
    return [...tables];
  }

  private async target(symbol: CheckerSymbol): Promise<CheckerSymbol> {
    return symbol.flags & SymbolFlags.Alias
      ? this.checker.getAliasedSymbol(symbol)
      : symbol;
  }

  private async isRelationalDeclaration(
    declaration: ts.Declaration | undefined,
  ): Promise<boolean> {
    if (declaration !== undefined && ts.isBindingElement(declaration)) {
      if (!declaration.dotDotDotToken) {
        return (
          literalKey(declaration.propertyName ?? declaration.name) === "query"
        );
      }
      return (
        ts.isBindingPattern(declaration.parent) &&
        this.isRelationalPattern(declaration.parent)
      );
    }
    return (
      declaration !== undefined &&
      (ts.isVariableDeclaration(declaration) ||
        ts.isParameterDeclaration(declaration)) &&
      declaration.initializer !== undefined &&
      (await this.isRelational(declaration.initializer))
    );
  }

  private async declaration(
    declaration: ts.Declaration | undefined,
  ): Promise<string | undefined> {
    if (declaration === undefined) return undefined;
    if (ts.isShorthandPropertyAssignment(declaration)) {
      return this.symbol(
        await this.checker.getShorthandAssignmentValueSymbol(declaration),
      );
    }
    if (
      ts.isPropertyAssignment(declaration) ||
      ((ts.isVariableDeclaration(declaration) ||
        ts.isParameterDeclaration(declaration)) &&
        ts.isIdentifier(declaration.name))
    ) {
      return declaration.initializer === undefined
        ? undefined
        : this.expression(declaration.initializer);
    }
    if (!ts.isBindingElement(declaration) || declaration.dotDotDotToken) {
      return undefined;
    }
    const key = literalKey(declaration.propertyName ?? declaration.name);
    return key === undefined || !ts.isBindingPattern(declaration.parent)
      ? undefined
      : this.property(declaration.parent, key);
  }
}

async function readTableSymbols(
  checker: Checker,
  sources: readonly (readonly [string, ts.SourceFile])[],
): Promise<{
  declaringFiles: Set<string>;
  tableBySymbol: Map<CheckerSymbol, string>;
  tablesBySqlName: Map<string, string>;
}> {
  const tableBySymbol = new Map<CheckerSymbol, string>();
  const tablesBySqlName = new Map<string, string>();
  const declaringFiles = new Set<string>();
  for (const [filePath, source] of sources) {
    for (const { name, sqlName } of declaredTables(source)) {
      const symbol = await checker.getSymbolAtLocation(name);
      if (symbol !== undefined) tableBySymbol.set(symbol, name.text);
      if (sqlName !== undefined) tablesBySqlName.set(sqlName, name.text);
      declaringFiles.add(filePath);
    }
  }
  return { declaringFiles, tableBySymbol, tablesBySqlName };
}

/** Drizzle's `schema` option builds the database `db.query` reads through. */
export function isDrizzleSchemaOption(node: ts.Expression): boolean {
  const option = node.parent;
  const call = option.parent?.parent;
  return (
    ts.isPropertyAssignment(option) &&
    option.initializer === node &&
    literalKey(option.name) === "schema" &&
    call !== undefined &&
    ts.isCallExpression(call) &&
    ts.isIdentifier(call.expression) &&
    call.expression.text === "drizzle"
  );
}

/** Schema values: exported schema objects and whatever reaches `drizzle`. */
function schemaValues(
  sources: readonly (readonly [string, ts.SourceFile])[],
  isSchemaModule: (filePath: string) => boolean,
): ts.Node[] {
  const values: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isExpression(node) && isDrizzleSchemaOption(node)) values.push(node);
    node.forEachChild(visit);
  };
  for (const [filePath, source] of sources) {
    visit(source);
    if (!isSchemaModule(filePath)) continue;
    values.push(...exportedObjectLiteralNames(source));
  }
  return values;
}

/** Names of exported variables initialized with an object literal. */
function exportedObjectLiteralNames(source: ts.SourceFile): ts.Node[] {
  const names: ts.Node[] = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !isExported(statement)) {
      continue;
    }
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer;
      if (
        initializer !== undefined &&
        ts.isObjectLiteralExpression(unwrap(initializer))
      ) {
        names.push(declaration.name);
      }
    }
  }
  return names;
}

/**
 * The keys Drizzle's `db.query` serves tables under: each table's export name,
 * as a schema module namespace keys it, and every key of a schema value. Two
 * schemas may serve different tables under one key, so a key reads them all.
 */
async function readQueryKeys(
  checker: Checker,
  schemaNodes: readonly ts.Node[],
  resolver: TableResolver,
  tableNames: Iterable<string>,
): Promise<Map<string, Set<string>>> {
  const tablesByQueryKey = new Map<string, Set<string>>();
  const serve = (key: string, table: string) =>
    tablesByQueryKey.set(
      key,
      (tablesByQueryKey.get(key) ?? new Set()).add(table),
    );
  for (const table of tableNames) serve(table, table);
  for (const node of schemaNodes) {
    const type = await checker.getTypeAtLocation(node);
    for (const property of await type.getProperties()) {
      const table = await resolver.symbol(property);
      if (table !== undefined) serve(property.name, table);
    }
  }
  return tablesByQueryKey;
}

export async function readTableCatalog(
  program: Program,
  sources: readonly (readonly [string, ts.SourceFile])[],
): Promise<TableCatalog> {
  const { checker } = program.getProject();
  const { declaringFiles, tableBySymbol, tablesBySqlName } =
    await readTableSymbols(checker, sources);
  const isSchemaModule = (filePath: string) =>
    declaringFiles.has(filePath) || schemaDirectoryPattern.test(filePath);
  const resolver = new TableResolver(checker, tableBySymbol);
  return {
    declaredTables: [...new Set(tableBySymbol.values())],
    isSchemaModule,
    resolver,
    tablesByQueryKey: await readQueryKeys(
      checker,
      schemaValues(sources, isSchemaModule),
      resolver,
      tableBySymbol.values(),
    ),
    tablesBySqlName,
  };
}
