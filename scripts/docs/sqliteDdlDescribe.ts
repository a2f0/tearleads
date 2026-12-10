/**
 * Describes a SQLite table directly from its canonical `CREATE [VIRTUAL] TABLE`
 * and `CREATE [UNIQUE] INDEX` DDL statements using an in-memory `bun:sqlite`
 * database plus balanced SQL clause parsing.
 */
import { Database } from "bun:sqlite";
import type { ParsedRustTable } from "./rustSchemaParser";
import type { DescribedTable } from "./schemaTypes";

interface TableInfoRow {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
  readonly hidden: number;
}

interface IndexListRow {
  readonly name: string;
  readonly unique: number;
  readonly origin: string;
}

interface ForeignKeyRow {
  readonly id: number;
}

export interface ParsedCreateIndex {
  readonly name: string;
  readonly table: string;
  readonly unique: boolean;
  readonly columns: readonly string[];
  readonly where: string | null;
}

function snakeToCamel(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, letter: string) =>
    letter.toUpperCase(),
  );
}

/** Advances past a SQL single- or double-quoted literal, returning its end index. */
function skipQuotedSql(sql: string, start: number, quote: "'" | '"'): number {
  let index = start + 1;
  while (index < sql.length) {
    if (sql[index] === quote) {
      if (sql[index + 1] === quote) index += 2;
      else return index;
    } else {
      index += 1;
    }
  }
  return sql.length - 1;
}

/**
 * Splits a comma-separated SQL clause list at depth 0, respecting single- and
 * double-quoted SQL literals and nested parentheses.
 */
function splitTopLevelSql(input: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index];
    if (ch === "'" || ch === '"') {
      index = skipQuotedSql(input, index, ch);
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      items.push(input.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail !== "") items.push(tail);
  return items;
}

function findMatchingParen(sql: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < sql.length; index += 1) {
    const ch = sql[index];
    if (ch === "'" || ch === '"') {
      index = skipQuotedSql(sql, index, ch);
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  throw new Error(`Unbalanced parentheses in SQL DDL: ${sql}`);
}

function unquoteIdentifier(raw: string): string {
  const trimmed = raw.trim();
  return /^"([^"]+)"$/.test(trimmed)
    ? trimmed.slice(1, -1).replaceAll('""', '"')
    : trimmed;
}

/** Parses one `CREATE [UNIQUE] INDEX IF NOT EXISTS ...` statement. */
export function parseCreateIndexDdl(sql: string): ParsedCreateIndex {
  const trimmed = sql.trim();
  const head =
    /^CREATE\s+(UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+"([^"]+)"\s+ON\s+"([^"]+)"\s*\(/.exec(
      trimmed,
    );
  if (head === null) {
    throw new Error(`Unsupported CREATE INDEX DDL: ${sql}`);
  }
  const openIndex = head[0].length - 1;
  const closeIndex = findMatchingParen(trimmed, openIndex);
  const columnList = trimmed.slice(openIndex + 1, closeIndex);
  const columns = splitTopLevelSql(columnList).map((entry) =>
    /^"([^"]+)"$/.test(entry) ? unquoteIdentifier(entry) : entry,
  );
  const rest = trimmed.slice(closeIndex + 1).trim();
  let where: string | null = null;
  if (rest !== "") {
    const whereMatch = /^WHERE\s+([\s\S]+)$/i.exec(rest);
    if (whereMatch === null) {
      throw new Error(`Unexpected trailing SQL in CREATE INDEX DDL: ${sql}`);
    }
    where = (whereMatch[1] ?? "").trim();
  }
  return {
    name: head[2] ?? "",
    table: head[3] ?? "",
    unique: head[1] !== undefined,
    columns,
    where,
  };
}

interface ParsedTableConstraints {
  readonly primaryKeys: readonly {
    readonly name: string | null;
    readonly columns: readonly string[];
  }[];
  readonly uniqueConstraints: readonly {
    readonly name: string | null;
    readonly columns: readonly string[];
  }[];
  readonly inlineUniqueColumns: ReadonlySet<string>;
}

const tablePkPattern =
  /^(?:CONSTRAINT\s+"([^"]+)"\s+)?PRIMARY\s+KEY\s*\(([\s\S]+)\)$/i;
const tableUniquePattern =
  /^(?:CONSTRAINT\s+"([^"]+)"\s+)?UNIQUE\s*\(([\s\S]+)\)$/i;
const unsupportedTableConstraintPattern =
  /^(?:CONSTRAINT\s+"[^"]+"\s+)?(?:CHECK|FOREIGN\s+KEY)\b/i;

function classifyTableClause(
  tableName: string,
  clause: string,
  primaryKeys: { name: string | null; columns: string[] }[],
  uniqueConstraints: { name: string | null; columns: string[] }[],
  inlineUniqueColumns: Set<string>,
): void {
  const tablePk = tablePkPattern.exec(clause);
  if (tablePk !== null) {
    const cols = splitTopLevelSql(tablePk[2] ?? "").map(unquoteIdentifier);
    primaryKeys.push({
      name: tablePk[1] ?? `${tableName}_${cols.join("_")}_pk`,
      columns: cols,
    });
    return;
  }
  const tableUnique = tableUniquePattern.exec(clause);
  if (tableUnique !== null) {
    const cols = splitTopLevelSql(tableUnique[2] ?? "").map(unquoteIdentifier);
    uniqueConstraints.push({
      name: tableUnique[1] ?? `${tableName}_${cols.join("_")}_unique`,
      columns: cols,
    });
    return;
  }
  if (unsupportedTableConstraintPattern.test(clause)) {
    throw new Error(
      `${tableName} declares a table-level CHECK or FOREIGN KEY constraint not yet supported by sqliteDdlDescribe`,
    );
  }
  const colMatch = /^"([^"]+)"\s+([\s\S]+)$/.exec(clause);
  if (colMatch === null) {
    throw new Error(
      `Unsupported CREATE TABLE clause in ${tableName}: ${clause}`,
    );
  }
  const colName = unquoteIdentifier(`"${colMatch[1] ?? ""}"`);
  const withoutStrings = (colMatch[2] ?? "").replace(/'(?:''|[^'])*'/g, "''");
  if (/\bCHECK\s*\(/i.test(withoutStrings)) {
    throw new Error(
      `${tableName}.${colName} declares an inline CHECK constraint not yet supported by sqliteDdlDescribe`,
    );
  }
  if (/\bUNIQUE\b/i.test(withoutStrings)) inlineUniqueColumns.add(colName);
}

function parseCreateTableConstraints(
  tableName: string,
  createSql: string,
): ParsedTableConstraints {
  const trimmed = createSql.trim();
  const openIndex = trimmed.indexOf("(");
  if (openIndex === -1) {
    throw new Error(`Missing column list in CREATE TABLE DDL for ${tableName}`);
  }
  const closeIndex = findMatchingParen(trimmed, openIndex);
  const clauses = splitTopLevelSql(trimmed.slice(openIndex + 1, closeIndex));
  const primaryKeys: { name: string | null; columns: string[] }[] = [];
  const uniqueConstraints: { name: string | null; columns: string[] }[] = [];
  const inlineUniqueColumns = new Set<string>();
  for (const clause of clauses) {
    classifyTableClause(
      tableName,
      clause,
      primaryKeys,
      uniqueConstraints,
      inlineUniqueColumns,
    );
  }
  return { primaryKeys, uniqueConstraints, inlineUniqueColumns };
}

function introspectIndexes(
  database: Database,
  table: ParsedRustTable,
): DescribedTable["indexes"] {
  const parsedIndexes = table.indexes.map((index) => {
    database.run(index.sql);
    const parsed = parseCreateIndexDdl(index.sql);
    if (parsed.table !== table.name) {
      throw new Error(
        `Index ${parsed.name} targets ${parsed.table}, not ${table.name}`,
      );
    }
    return {
      name: parsed.name,
      unique: parsed.unique,
      columns: parsed.columns,
      where: parsed.where,
      method: null,
    };
  });
  if (table.kind === "table") {
    const createdIndexes = database
      .query<IndexListRow, [string]>(
        'SELECT name, "unique", origin FROM pragma_index_list(?)',
      )
      .all(table.name);
    const explicitCount = createdIndexes.filter(
      (row) => row.origin === "c",
    ).length;
    if (explicitCount !== parsedIndexes.length) {
      throw new Error(
        `${table.name} declared ${parsedIndexes.length} indexes, but SQLite created ${explicitCount}`,
      );
    }
  }
  return parsedIndexes;
}

/**
 * Describes one canonical Rust `TableDefinition` into the `DescribedTable`
 * format consumed by `generateDatabaseReference.ts`.
 */
export function describeRustTable(table: ParsedRustTable): DescribedTable {
  const expectedPrefix =
    table.kind === "virtual"
      ? `CREATE VIRTUAL TABLE IF NOT EXISTS "${table.name}"`
      : `CREATE TABLE IF NOT EXISTS "${table.name}"`;
  if (!table.createSql.trim().startsWith(expectedPrefix)) {
    throw new Error(
      `${table.exportName} create_sql must start with ${expectedPrefix}`,
    );
  }
  if (table.kind === "virtual" && table.indexes.length > 0) {
    throw new Error(
      `${table.exportName} virtual table must not declare secondary indexes`,
    );
  }

  const database = new Database(":memory:");
  try {
    // External-content FTS5 tables only name their content table here. The
    // tokenizer does not change the columns, and on macOS Bun uses the system
    // SQLite, which may predate options such as `remove_diacritics` for
    // `trigram` (SQLite 3.45), so it is left out of this introspection.
    const introspectSql =
      table.kind === "virtual"
        ? table.createSql.replace(/,\s*tokenize\s*=\s*'[^']*'/i, "")
        : table.createSql;
    database.run(introspectSql);

    const infoRows = database
      .query<TableInfoRow, [string]>(
        'SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid',
      )
      .all(table.name)
      .filter((column) => column.hidden === 0);

    const foreignKeys = database
      .query<ForeignKeyRow, [string]>(
        "SELECT id FROM pragma_foreign_key_list(?)",
      )
      .all(table.name);
    if (foreignKeys.length > 0) {
      throw new Error(
        `${table.name} declares a foreign key not yet supported by sqliteDdlDescribe`,
      );
    }

    const indexes = introspectIndexes(database, table);
    const constraints =
      table.kind === "table"
        ? parseCreateTableConstraints(table.name, table.createSql)
        : {
            primaryKeys: [],
            uniqueConstraints: [],
            inlineUniqueColumns: new Set<string>(),
          };

    const hasTablePrimaryKey = constraints.primaryKeys.length > 0;
    const columns = infoRows.map((column) => ({
      key: snakeToCamel(column.name),
      name: column.name,
      type: column.type.toLowerCase(),
      notNull: column.notnull === 1,
      default: column.dflt_value,
      primaryKey: !hasTablePrimaryKey && column.pk === 1,
      unique: constraints.inlineUniqueColumns.has(column.name),
      uniqueName: null,
      enumValues: null,
    }));

    return {
      exportName: table.exportName,
      name: table.name,
      kind: table.kind,
      columns,
      primaryKeys: constraints.primaryKeys,
      uniqueConstraints: constraints.uniqueConstraints,
      indexes,
      foreignKeys: [],
      checks: [],
      ddl: [table.createSql, ...table.indexes.map((index) => index.sql)],
    };
  } finally {
    database.close();
  }
}
