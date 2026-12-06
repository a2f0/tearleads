/**
 * Checks a table comment's `Indexes:` list against the keys the table
 * declares, so the prose the reference publishes cannot describe an index
 * that does not exist. Each item opens with one code span naming the columns,
 * by property key or SQL name, and a partial index's predicate:
 *
 *     Indexes:
 *     - `eventId` is unique to reject a reused client event id.
 *     - `(objectKind, objectId)` supports object-history queries.
 *     - `(containerId) where containerId is not null` serves container scans.
 *
 * An item matches a primary key, unique constraint, or index over the same
 * columns in the same order, with a `where` predicate matching the key's
 * predicate (after resolving column names and normalizing case, quotes,
 * whitespace, plural `a and b are [not] null` shorthand, and `and` conjunct
 * order), or no predicate for a non-partial key. An item may instead name the
 * index or constraint itself, by its SQL name.
 */
import { type ColumnName, listItems } from "./tableDocs";

/** A key the table declares: its SQL columns in order, and partial predicate. */
export interface DeclaredKey {
  readonly name: string | null;
  readonly columns: readonly string[];
  readonly where: string | null;
}

const columnList = "[A-Za-z_]\\w*(?:\\s*,\\s*[A-Za-z_]\\w*)*";
const itemPattern = new RegExp(
  `^- \`(?:\\((${columnList})\\)|(${columnList}))(?:\\s+where\\s+([^\`]+))?\``,
);

function sameStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, position) => value === right[position])
  );
}

/** Strips outer matching parentheses when they wrap the whole expression. */
function unwrapParens(expression: string): string {
  let current = expression.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let wrapsWhole = true;
    for (let index = 0; index < current.length - 1; index += 1) {
      const char = current[index];
      if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
      if (depth === 0) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

/**
 * Normalizes a partial-index predicate into sorted canonical conjuncts so
 * schema prose (using property keys, unquoted identifiers, or `a and b are
 * null`) compares meaningfully against rendered SQL.
 */
function normalizePredicate(
  predicate: string,
  columns: readonly ColumnName[],
): string[] {
  const byIdentifier = new Map<string, string>();
  for (const column of columns) {
    byIdentifier.set(column.key, column.name.toLowerCase());
    byIdentifier.set(column.name, column.name.toLowerCase());
    byIdentifier.set(column.name.toLowerCase(), column.name.toLowerCase());
  }

  let normalized = unwrapParens(
    predicate.replaceAll('"', "").replace(/\s+/g, " ").trim(),
  ).replace(/[A-Za-z_]\w*/g, (token) => {
    return byIdentifier.get(token) ?? token.toLowerCase();
  });

  // Expand English shorthand like `parent_id and system_slot are [not] null`.
  normalized = normalized.replace(
    /\b([a-z_]\w*(?:\s*,\s*[a-z_]\w*)*)\s*,?\s+and\s+([a-z_]\w*)\s+are\s+(not\s+)?null\b/g,
    (_, head: string, tail: string, notPart: string | undefined) => {
      const names = [...head.split(",").map((part) => part.trim()), tail];
      const suffix = notPart === undefined ? "is null" : "is not null";
      return names.map((name) => `${name} ${suffix}`).join(" and ");
    },
  );

  // Only split and reorder plain conjunctions; predicates with `or` or
  // `between` compare verbatim after identifier/whitespace normalization.
  if (/\b(?:or|between)\b/.test(normalized)) {
    return [normalized];
  }

  return normalized
    .split(/\s+and\s+/)
    .map((conjunct) => unwrapParens(conjunct))
    .filter((conjunct) => conjunct !== "")
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function samePredicate(
  declaredWhere: string | null,
  itemWhere: string | undefined,
  columns: readonly ColumnName[],
): boolean {
  if (declaredWhere === null) return itemWhere === undefined;
  if (itemWhere === undefined) return false;
  return sameStrings(
    normalizePredicate(declaredWhere, columns),
    normalizePredicate(itemWhere, columns),
  );
}

/** Whether one `Indexes:` item names a key the table declares. */
function matchesKey(
  item: string,
  columns: readonly ColumnName[],
  keys: readonly DeclaredKey[],
): boolean {
  const span = /^- `([^`]+)`/.exec(item)?.[1];
  if (keys.some((key) => key.name !== null && key.name === span)) return true;
  const match = itemPattern.exec(item);
  if (match === null) return false;
  const names = (match[1] ?? match[2] ?? "")
    .split(",")
    .map((name) => name.trim());
  const resolved = names.map(
    (name) =>
      columns.find((column) => column.key === name || column.name === name)
        ?.name,
  );
  if (resolved.some((name) => name === undefined)) return false;
  const resolvedNames = resolved.filter((name) => name !== undefined);
  const itemWhere = match[3];
  return keys.some(
    (key) =>
      sameStrings(key.columns, resolvedNames) &&
      samePredicate(key.where, itemWhere, columns),
  );
}

/** The opening code span of each `Indexes:` item that names no declared key. */
export function unmatchedIndexItems(
  comment: string,
  columns: readonly ColumnName[],
  keys: readonly DeclaredKey[],
): string[] {
  const lines = comment.split("\n");
  const heading = lines.findIndex((line) => line.trim() === "Indexes:");
  if (heading === -1) return [];
  return listItems(lines, heading + 1)
    .items.filter((item) => !matchesKey(item, columns, keys))
    .map((item) => /^- (`[^`]*`)/.exec(item)?.[1] ?? item.split("\n")[0] ?? "");
}
