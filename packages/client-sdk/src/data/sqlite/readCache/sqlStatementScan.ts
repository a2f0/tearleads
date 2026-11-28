/**
 * Pure SQL statement scanner for client SQLite read-cache invalidation and
 * transaction-boundary tracking. Strips comments and splits multi-statement
 * batches outside quoted literals/identifiers so leading comments or chained
 * statements cannot bypass invalidation or desynchronize transaction depth.
 */

export type SqlTxBoundary =
  | { readonly kind: "begin" }
  | { readonly kind: "commit" }
  | { readonly kind: "rollback" }
  | { readonly kind: "savepoint"; readonly name: string }
  | { readonly kind: "release"; readonly name: string }
  | { readonly kind: "rollback_to"; readonly name: string };

const BARE_READ_ONLY_PRAGMAS = new Set([
  "busy_timeout",
  "cipher_version",
  "compile_options",
  "data_version",
  "database_list",
  "foreign_keys",
  "freelist_count",
  "journal_mode",
  "page_count",
  "page_size",
  "schema_version",
  "synchronous",
  "user_version",
]);

const ARG_READ_ONLY_PRAGMAS = new Set([
  "foreign_key_list",
  "index_info",
  "index_list",
  "integrity_check",
  "quick_check",
  "table_info",
  "table_xinfo",
]);

function skipQuotedSegment(
  sql: string,
  start: number,
  quote: string,
  closing: string,
): number {
  let index = start + 1;
  while (index < sql.length) {
    if (sql[index] === closing) {
      if (quote === closing && sql[index + 1] === closing) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return sql.length;
}

function skipComment(sql: string, start: number): number | null {
  const ch = sql[start];
  const next = sql[start + 1];
  if (ch === "-" && next === "-") {
    const newline = sql.indexOf("\n", start + 2);
    return newline === -1 ? sql.length : newline + 1;
  }
  if (ch === "/" && next === "*") {
    const close = sql.indexOf("*/", start + 2);
    return close === -1 ? sql.length : close + 2;
  }
  return null;
}

function closingQuoteFor(ch: string): string | null {
  if (ch === "'" || ch === '"' || ch === "`") return ch;
  if (ch === "[") return "]";
  return null;
}

/** Splits `sql` into trimmed statements with `--` and `/*...*\/` comments removed. */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let index = 0;
  while (index < sql.length) {
    const afterComment = skipComment(sql, index);
    if (afterComment !== null) {
      current += " ";
      index = afterComment;
      continue;
    }
    const ch = sql[index] ?? "";
    const closing = closingQuoteFor(ch);
    if (closing !== null) {
      const end = skipQuotedSegment(sql, index, ch, closing);
      current += sql.slice(index, end);
      index = end;
      continue;
    }
    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      current = "";
      index += 1;
      continue;
    }
    current += ch;
    index += 1;
  }
  const trailing = current.trim();
  if (trailing.length > 0) statements.push(trailing);
  return statements;
}

export function leadingSqlKeyword(statement: string): string {
  let end = 0;
  while (end < statement.length) {
    const ch = statement.charCodeAt(end);
    if (ch <= 32 || ch === 40 || ch === 59) break;
    end += 1;
  }
  return statement.slice(0, end).toUpperCase();
}

function normalizeSqlIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("`") && trimmed.endsWith("`")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).toLowerCase();
  }
  return trimmed.toLowerCase();
}

const SAVEPOINT_NAME_PATTERN =
  /^SAVEPOINT\s+((?:"[^"]*"|`[^`]*`|\[[^\]]*\]|'[^']*'|[^\s;]+))/i;
const RELEASE_NAME_PATTERN =
  /^RELEASE\s+(?:SAVEPOINT\s+)?((?:"[^"]*"|`[^`]*`|\[[^\]]*\]|'[^']*'|[^\s;]+))/i;
const ROLLBACK_TO_PATTERN =
  /^ROLLBACK\s+(?:TRANSACTION\s+)?TO\s+(?:SAVEPOINT\s+)?((?:"[^"]*"|`[^`]*`|\[[^\]]*\]|'[^']*'|[^\s;]+))/i;

export function classifySqlTransactionStatement(
  statement: string,
): SqlTxBoundary | null {
  const keyword = leadingSqlKeyword(statement);
  if (keyword === "BEGIN") return { kind: "begin" };
  if (keyword === "COMMIT" || keyword === "END") return { kind: "commit" };
  if (keyword === "SAVEPOINT") {
    const match = SAVEPOINT_NAME_PATTERN.exec(statement);
    return {
      kind: "savepoint",
      name: normalizeSqlIdentifier(match?.[1] ?? ""),
    };
  }
  if (keyword === "RELEASE") {
    const match = RELEASE_NAME_PATTERN.exec(statement);
    return {
      kind: "release",
      name: normalizeSqlIdentifier(match?.[1] ?? ""),
    };
  }
  if (keyword === "ROLLBACK") {
    const match = ROLLBACK_TO_PATTERN.exec(statement);
    if (match) {
      return {
        kind: "rollback_to",
        name: normalizeSqlIdentifier(match[1] ?? ""),
      };
    }
    return { kind: "rollback" };
  }
  return null;
}

const READ_PRAGMA_PATTERN =
  /^PRAGMA\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))?\s*$/i;

export function isReadOnlyPragma(statement: string): boolean {
  if (statement.includes("=")) return false;
  const match = READ_PRAGMA_PATTERN.exec(statement);
  if (!match?.[1]) return false;
  const name = match[1].toLowerCase();
  if (match[2]) return ARG_READ_ONLY_PRAGMAS.has(name);
  return BARE_READ_ONLY_PRAGMAS.has(name) || ARG_READ_ONLY_PRAGMAS.has(name);
}

const CREATE_TRIGGER_PATTERN = /^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i;

export function isCreateTriggerStatement(statement: string): boolean {
  return CREATE_TRIGGER_PATTERN.test(statement);
}
