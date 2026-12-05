/**
 * Splits a table's doc comment into its description and the notes its
 * `Columns:` list gives each column. A list item names one or more columns in
 * code spans before a colon, by property key or SQL name:
 *
 *     Columns:
 *     - `storageKey`: Storage key for the encrypted bytes.
 *     - `failedAttempts` / `lockedUntil`: Consecutive wrong codes and the
 *       lockout they started.
 *
 * A name ending in `*` names every column whose key or SQL name starts with
 * the rest. An item that names no known column stays in the description, so
 * a stale note is shown rather than lost, and is reported to the caller.
 */

export interface ColumnName {
  /** The Drizzle property key. */
  readonly key: string;
  /** The SQL column name. */
  readonly name: string;
}

export interface TableDocs {
  readonly description: string;
  /** Notes by SQL column name. */
  readonly columns: ReadonlyMap<string, string>;
  /** Names a `Columns:` item gives that match no column. */
  readonly unknownNames: readonly string[];
}

const listHeading = /^Columns(?: \([^)]*\))?:$/;
const itemHead =
  /^- ((?:`[^`]+`)(?:\s*(?:,|\/|&|\band\b)\s*`[^`]+`)*)\s*:\s*([\s\S]*)$/;

/** The list items after a heading line, and the index where the list ends. */
export function listItems(
  lines: readonly string[],
  start: number,
): { readonly items: string[]; readonly end: number } {
  const items: string[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.startsWith("- ")) {
      items.push(line);
    } else if (items.length > 0 && /^\s+\S/.test(line)) {
      items[items.length - 1] += `\n${line.trim()}`;
    } else if (line.trim() === "") {
      const next = lines.slice(index + 1).find((later) => later.trim() !== "");
      if (!next?.startsWith("- ")) break;
    } else {
      break;
    }
    index += 1;
  }
  return { items, end: index };
}

/** The columns a list item names: exact keys or names, or `prefix*`. */
function columnsNamed(
  columns: readonly ColumnName[],
  name: string,
): readonly string[] {
  const prefix = name.endsWith("*") ? name.slice(0, -1) : undefined;
  return columns
    .filter((column) =>
      prefix === undefined
        ? column.key === name || column.name === name
        : prefix !== "" &&
          (column.key.startsWith(prefix) || column.name.startsWith(prefix)),
    )
    .map((column) => column.name);
}

/** One `Columns:` item: its note and the columns it names, or what it misses. */
function parseItem(
  item: string,
  columns: readonly ColumnName[],
):
  | {
      readonly kind: "note";
      readonly targets: readonly string[];
      readonly note: string;
    }
  | { readonly kind: "unmatched"; readonly unknownNames: readonly string[] } {
  const match = itemHead.exec(item);
  if (match === null) return { kind: "unmatched", unknownNames: [] };
  const names = [...(match[1] ?? "").matchAll(/`([^`]+)`/g)].map(
    (name) => name[1] ?? "",
  );
  const targets = names.map((name) => columnsNamed(columns, name));
  const unknownNames = names.filter(
    (_, position) => targets[position]?.length === 0,
  );
  if (unknownNames.length > 0) return { kind: "unmatched", unknownNames };
  return {
    kind: "note",
    targets: [...new Set(targets.flat())],
    note: (match[2] ?? "").trim(),
  };
}

export function tableDocs(
  comment: string,
  columns: readonly ColumnName[],
): TableDocs {
  const lines = comment.split("\n");
  const heading = lines.findIndex((line) => listHeading.test(line.trim()));
  if (heading === -1) {
    return {
      description: comment.trim(),
      columns: new Map(),
      unknownNames: [],
    };
  }
  const { items, end } = listItems(lines, heading + 1);
  const notes = new Map<string, string>();
  const unmatched: string[] = [];
  const unknownNames: string[] = [];
  for (const item of items) {
    const parsed = parseItem(item, columns);
    if (parsed.kind === "unmatched") {
      // Back in the description, a wrapped item's continuation is indented
      // again, so the site reads it as part of the item, not new prose.
      unmatched.push(item.replaceAll("\n", "\n  "));
      unknownNames.push(...parsed.unknownNames);
      continue;
    }
    for (const target of parsed.targets) {
      const existing = notes.get(target);
      notes.set(
        target,
        existing === undefined ? parsed.note : `${existing}\n\n${parsed.note}`,
      );
    }
  }
  const kept = [
    ...lines.slice(0, heading),
    ...(unmatched.length > 0 ? [lines[heading] ?? "", ...unmatched] : []),
    ...lines.slice(end),
  ];
  return {
    description: kept
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    columns: notes,
    unknownNames,
  };
}
