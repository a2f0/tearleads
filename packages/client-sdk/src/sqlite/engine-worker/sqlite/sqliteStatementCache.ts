type SqliteBindScalar = string | number | bigint | Uint8Array | null;

/** The part of a `sqlite3.wasm` `oo1.Stmt` the cache drives. */
export interface CacheableSqliteStatement {
  readonly columnCount: number;
  readonly parameterCount: number;
  bind(values: SqliteBindScalar[]): unknown;
  step(): boolean;
  get(target: unknown[]): unknown;
  getColumnNames(target: string[]): unknown;
  reset(alsoClearBinds?: boolean): unknown;
  finalize(): unknown;
}

/**
 * How the worker runs a statement:
 * - `cacheable`: one data statement, run on a cached prepared statement;
 * - `transaction`: one transaction-control statement, run uncached;
 * - `other`: anything else (DDL, `PRAGMA`, `ROLLBACK`, several statements, or
 *   SQL this cannot tell apart from those), run uncached after dropping every
 *   cached statement, since it may change the schema they were compiled for.
 */
export type SqlStatementKind = "cacheable" | "transaction" | "other";

const CACHEABLE = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "WITH",
]);
const TRANSACTION = new Set(["BEGIN", "COMMIT", "END", "SAVEPOINT", "RELEASE"]);

/**
 * Classifies `sql` by its first keyword. A `;` anywhere but the end counts as
 * a second statement even inside a string literal: that costs a dropped cache
 * and an uncached run, while preparing the first of several statements would
 * silently drop the rest.
 */
export function classifySql(sql: string): SqlStatementKind {
  const statement = sql.trim().replace(/[;\s]+$/, "");
  if (statement.includes(";")) {
    return "other";
  }
  const keyword = /^[A-Za-z]+/.exec(statement)?.[0].toUpperCase() ?? "";
  if (CACHEABLE.has(keyword)) {
    return "cacheable";
  }
  return TRANSACTION.has(keyword) ? "transaction" : "other";
}

function finalizeQuietly(statement: CacheableSqliteStatement): void {
  try {
    statement.finalize();
  } catch {
    // The statement is being discarded; its own failure is already reported.
  }
}

/** Runs `statement` once, as `oo1.DB.exec` does with `rowMode: "array"`. */
function runStatement(
  statement: CacheableSqliteStatement,
  bind: ReadonlyArray<SqliteBindScalar> | undefined,
  columnNames: string[] | undefined,
): unknown[][] {
  if (bind !== undefined && statement.parameterCount > 0) {
    statement.bind([...bind]);
  }
  const rows: unknown[][] = [];
  if (statement.columnCount === 0) {
    statement.step();
    return rows;
  }
  while (statement.step()) {
    const row: unknown[] = [];
    statement.get(row);
    rows.push(row);
  }
  // Read after stepping: a statement recompiled for a changed schema reports
  // its new columns only once it has run.
  if (columnNames !== undefined) {
    statement.getColumnNames(columnNames);
  }
  return rows;
}

/**
 * Bounded least-recently-used cache of prepared statements for one SQLite
 * connection. A statement is out of the cache while it runs and goes back only
 * after a clean reset that clears its bindings, so a statement that failed, or
 * one still holding bound values, is never kept.
 */
export class SqliteStatementCache<
  S extends CacheableSqliteStatement = CacheableSqliteStatement,
> {
  private readonly statements = new Map<string, S>();

  constructor(
    private readonly prepare: (sql: string) => S,
    private readonly capacity = 64,
  ) {}

  get size(): number {
    return this.statements.size;
  }

  /** Runs one `cacheable` statement and returns its rows as arrays. */
  run(
    sql: string,
    bind?: ReadonlyArray<SqliteBindScalar>,
    columnNames?: string[],
  ): unknown[][] {
    return this.use(sql, (statement) =>
      runStatement(statement, bind, columnNames),
    );
  }

  /**
   * Runs one `cacheable` statement with `run`, which gets it prepared and
   * unbound and may bind and step it but neither resets nor finalizes it.
   */
  use<T>(sql: string, run: (statement: S) => T): T {
    const cached = this.statements.get(sql);
    this.statements.delete(sql);
    const statement = cached ?? this.prepare(sql);
    let result: T;
    try {
      result = run(statement);
      statement.reset(true);
    } catch (error: unknown) {
      finalizeQuietly(statement);
      throw error;
    }
    this.statements.set(sql, statement);
    if (this.statements.size > this.capacity) {
      for (const [oldestSql, oldest] of this.statements) {
        this.statements.delete(oldestSql);
        finalizeQuietly(oldest);
        break;
      }
    }
    return result;
  }

  /** Finalizes every cached statement: before a schema change and on close. */
  clear(): void {
    for (const statement of this.statements.values()) {
      finalizeQuietly(statement);
    }
    this.statements.clear();
  }
}
