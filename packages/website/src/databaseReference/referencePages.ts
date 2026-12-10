import {
  createTextRenderer,
  type GlossaryPage,
  glossaryTerms,
  type Paragraph,
} from "../apiReference/richText";
import {
  type DatabaseColumn,
  type DatabaseDocument,
  type DatabaseForeignKey,
  type DatabaseId,
  type DatabaseIndex,
  type DatabaseTable,
  parseDatabaseDocument,
} from "./databaseDocument";
import { type DocText, docText, summarySentence } from "./docText";

export const databaseReferencePath = "/docs/database/";

export function databasePath(database: DatabaseId): string {
  return `${databaseReferencePath}${database}/`;
}

export function tablePath(database: DatabaseId, table: string): string {
  return `${databasePath(database)}${table}/`;
}

/** What a database's newest schema version is called: "as of <this> <name>". */
export function schemaVersionLabel(database: DatabaseId): string {
  return database === "postgres" ? "migration" : "local schema step";
}

/** A group's anchor on the database index: the module the tables share. */
export function groupAnchor(source: string): string {
  return (source.split("/").at(-1) ?? source)
    .replace(/\.(?:ts|rs)$/, "")
    .replaceAll("_", "-")
    .replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

// Module names that do not read as titles once split into words.
const groupTitles: Readonly<Record<string, string>> = {
  "packages/loro/src/server/schema.ts": "Documents and updates",
  "packages/api-shared/src/schema/revenuecatWebhookEvents.ts":
    "RevenueCat webhook events",
  "packages/client-sdk/src/data/sqlite/migrations/migrateLocalSchema.ts":
    "Local schema migrations",
};

/**
 * `blobContentKeys.ts` reads as "Blob content keys";
 * `document_loro_windows.rs` reads as "Document Loro windows".
 */
export function groupTitle(source: string): string {
  const known = groupTitles[source];
  if (known !== undefined) return known;
  const words = (source.split("/").at(-1) ?? source)
    .replace(/\.(?:ts|rs)$/, "")
    .replace(/(?:Schema|_schema)$/, "")
    .split(/(?=[A-Z])|_/)
    .filter((word) => word !== "")
    .map((word) =>
      word.toLowerCase() === "loro" ? "Loro" : word.toLowerCase(),
    );
  const title = words.join(" ");
  return title.charAt(0).toUpperCase() + title.slice(1);
}

export interface TableGroup {
  readonly title: string;
  readonly anchor: string;
  readonly source: string;
  readonly tables: readonly {
    readonly table: DatabaseTable;
    readonly summary: Paragraph;
  }[];
}

export interface ColumnRow {
  readonly column: DatabaseColumn;
  readonly flags: readonly string[];
  readonly references: readonly DatabaseForeignKey[];
  readonly description: DocText;
}

export interface IndexRow {
  readonly index: DatabaseIndex;
  readonly description: DocText;
}

export interface ConstraintRow {
  readonly label: string;
  readonly columns: readonly string[];
  readonly detail: string | null;
  readonly foreignKey: DatabaseForeignKey | null;
  readonly description: DocText;
}

export interface TablePage {
  readonly table: DatabaseTable;
  readonly group: TableGroup;
  /** The description's first paragraph, for the page header. */
  readonly lead: DocText;
  /** The rest of the description. */
  readonly details: DocText;
  readonly columns: readonly ColumnRow[];
  /** Keys and constraints other than indexes, with their notes. */
  readonly constraints: readonly ConstraintRow[];
  readonly indexes: readonly IndexRow[];
  /** Foreign keys in other tables that point at this one. */
  readonly referencedBy: readonly {
    readonly table: string;
    readonly foreignKey: DatabaseForeignKey;
  }[];
  readonly neighbours: {
    readonly previous: DatabaseTable | undefined;
    readonly next: DatabaseTable | undefined;
  };
}

export interface DatabaseReference {
  readonly document: DatabaseDocument;
  readonly groups: readonly TableGroup[];
  readonly tablePage: (name: string) => TablePage;
}

function columnFlags(
  column: DatabaseColumn,
  table: DatabaseTable,
): readonly string[] {
  const singleKey = table.primaryKeys.some(
    (key) => key.columns.length === 1 && key.columns[0] === column.name,
  );
  return [
    ...(column.primaryKey || singleKey ? ["primary key"] : []),
    column.notNull ? "not null" : "nullable",
    ...(column.unique ? ["unique"] : []),
    ...(column.default === null ? [] : [`default ${column.default}`]),
  ];
}

function byName(left: { name: string }, right: { name: string }): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

function groupTables(
  document: DatabaseDocument,
  summarize: (text: string) => Paragraph,
): TableGroup[] {
  const bySource = new Map<string, DatabaseTable[]>();
  for (const table of document.tables) {
    const tables = bySource.get(table.source) ?? [];
    tables.push(table);
    bySource.set(table.source, tables);
  }
  return [...bySource.entries()]
    .map(([source, tables]) => ({
      title: groupTitle(source),
      anchor: groupAnchor(source),
      source,
      tables: tables.sort(byName).map((table) => ({
        table,
        summary: summarize(summarySentence(table.description)),
      })),
    }))
    .sort((left, right) => byName({ name: left.title }, { name: right.title }));
}

type Describe = (text: string | null) => DocText;

function actionDetail(event: string, action: string | null): string | null {
  return action === null || action === "no action"
    ? null
    : `on ${event} ${action}`;
}

function columnRows(table: DatabaseTable, describe: Describe): ColumnRow[] {
  return table.columns.map((column) => ({
    column,
    flags: columnFlags(column, table),
    references: table.foreignKeys.filter((key) =>
      key.columns.includes(column.name),
    ),
    description: describe(column.description),
  }));
}

function constraintRows(
  table: DatabaseTable,
  describe: Describe,
): ConstraintRow[] {
  return [
    ...table.primaryKeys
      .filter((key) => key.columns.length > 1)
      .map((key) => ({
        label: "Primary key",
        columns: key.columns,
        detail: null,
        foreignKey: null,
        description: describe(key.description),
      })),
    ...table.uniqueConstraints.map((key) => ({
      label: "Unique",
      columns: key.columns,
      detail: null,
      foreignKey: null,
      description: describe(key.description),
    })),
    ...table.foreignKeys.map((key) => ({
      label: "Foreign key",
      columns: key.columns,
      // `no action` is the default, so only other actions are worth a word.
      detail: [
        actionDetail("delete", key.onDelete),
        actionDetail("update", key.onUpdate),
      ]
        .filter((part) => part !== null)
        .join(", "),
      foreignKey: key,
      description: describe(key.description),
    })),
    ...table.checks.map((check) => ({
      label: check.name === null ? "Check" : `Check ${check.name}`,
      columns: [],
      detail: check.expression,
      foreignKey: null,
      description: describe(check.description),
    })),
  ];
}

export function createDatabaseReference(
  text: string,
  glossary: readonly GlossaryPage[],
): DatabaseReference {
  const document = parseDatabaseDocument(text);
  const terms = glossaryTerms(glossary);
  const plain = createTextRenderer([]);
  const groups = groupTables(document, (summary) => plain(summary).flat());
  const ordered = groups.flatMap((group) =>
    group.tables.map(({ table }) => table),
  );
  const tablePage = (name: string): TablePage => {
    const position = ordered.findIndex((table) => table.name === name);
    const table = ordered[position];
    const group = groups.find((candidate) =>
      candidate.tables.some((entry) => entry.table.name === name),
    );
    if (table === undefined || group === undefined) {
      throw new Error(`No ${document.database} table ${name}`);
    }
    // One renderer per page: each glossary term links at its first mention,
    // so the page's text is rendered in reading order.
    const render = createTextRenderer(terms);
    const describe = (text: string | null) => docText(render, text);
    const [first, ...rest] = describe(table.description);
    const leadParagraph = first?.kind === "paragraph";
    const columns = columnRows(table, describe);
    const constraints = constraintRows(table, describe);
    return {
      table,
      group,
      lead: leadParagraph && first !== undefined ? [first] : [],
      details: leadParagraph ? rest : [...(first ? [first] : []), ...rest],
      columns,
      constraints,
      indexes: table.indexes.map((index) => ({
        index,
        description: describe(index.description),
      })),
      referencedBy: document.tables.flatMap((other) =>
        other.foreignKeys
          .filter((key) => key.foreignTable === table.name)
          .map((foreignKey) => ({ table: other.name, foreignKey })),
      ),
      neighbours: {
        previous: ordered[position - 1],
        next: ordered[position + 1],
      },
    };
  };
  return { document, groups, tablePage };
}
