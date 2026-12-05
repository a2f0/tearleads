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
 * columns in the same order, partial exactly when the item gives a predicate.
 * An item may instead name the index or constraint itself, by its SQL name.
 */
import { type ColumnName, listItems } from "./tableDocs";

/** A key the table declares: its SQL columns in order, and whether partial. */
export interface DeclaredKey {
  readonly name: string | null;
  readonly columns: readonly string[];
  readonly partial: boolean;
}

const columnList = "[A-Za-z_]\\w*(?:\\s*,\\s*[A-Za-z_]\\w*)*";
const itemPattern = new RegExp(
  `^- \`(?:\\((${columnList})\\)|(${columnList}))(\\s+where\\s+[^\`]+)?\``,
);

function sameColumns(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((column, position) => column === right[position])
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
  const partial = match[3] !== undefined;
  return keys.some(
    (key) =>
      key.partial === partial &&
      sameColumns(
        key.columns,
        resolved.filter((name) => name !== undefined),
      ),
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
