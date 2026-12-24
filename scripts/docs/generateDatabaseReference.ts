/**
 * Generates the database schema references the website renders:
 * generated/database/postgres.json (the API's Postgres tables, described from
 * Drizzle via `bun run schema:describe`) and generated/database/sqlite.json (the
 * client's canonical Rust SQLite catalog under
 * packages/core/crates/tearleads-client/src/schema/, parsed directly in Bun
 * without invoking `cargo`).
 *
 * Each table's definition is joined with the doc comments written beside it,
 * its columns, its enums, and its indexes. `--check` fails when a committed
 * reference is stale.
 */
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { type TypeScriptApi, withTypeScript } from "../lib/typescriptApi";
import { type DeclaredKey, unmatchedIndexItems } from "./indexDocs";
import { loadRustSchema } from "./rustSchemaDescribe";
import { schemaComments } from "./schemaComments";
import type {
  DeclaredTable,
  DescribedTable,
  Description,
  NamedConstraint,
} from "./schemaTypes";
import { enumDocs, tableDocs } from "./tableDocs";

export type { DeclaredTable, Description };

interface DrizzleDatabaseSource {
  readonly kind: "drizzle";
  readonly id: "postgres" | "sqlite";
  readonly title: string;
  readonly packageDirectory: string;
  /** Repository-relative globs of the modules that declare the tables. */
  readonly sources: readonly string[];
  /**
   * Optional repository-relative globs of host-defined schema modules outside
   * `packageDirectory`, passed to `schema:describe` on the command line so
   * lower packages never import upper ones.
   */
  readonly extraSchemaSources?: readonly string[];
  readonly output: string;
}

interface RustDatabaseSource {
  readonly kind: "rust";
  readonly id: "sqlite";
  readonly title: string;
  readonly tableRegistry: string;
  /** Repository-relative globs of the Rust table modules. */
  readonly sources: readonly string[];
  readonly baselineMigrationsSource: string;
  readonly migrationsRegistrySource: string;
  readonly extraSchemaSources?: readonly string[];
  readonly output: string;
}

type DatabaseSource = DrizzleDatabaseSource | RustDatabaseSource;

const repositoryRoot = resolve(import.meta.dir, "../..");

export const databaseSources: readonly DatabaseSource[] = [
  {
    kind: "drizzle",
    id: "postgres",
    title: "API Postgres",
    packageDirectory: "packages/api-shared",
    sources: [
      "packages/api-shared/src/schema/*.ts",
      "packages/loro/src/server/schema.ts",
    ],
    output: "generated/database/postgres.json",
  },
  {
    kind: "rust",
    id: "sqlite",
    title: "Client SQLite",
    tableRegistry:
      "packages/core/crates/tearleads-client/src/schema/tables/mod.rs",
    sources: ["packages/core/crates/tearleads-client/src/schema/tables/*.rs"],
    baselineMigrationsSource:
      "packages/core/crates/tearleads-client/src/persistence/migrations.rs",
    migrationsRegistrySource:
      "packages/core/crates/tearleads-client/src/schema/migrations_registry.rs",
    output: "generated/database/sqlite.json",
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const tableArrays = [
  "columns",
  "primaryKeys",
  "uniqueConstraints",
  "indexes",
  "foreignKeys",
  "checks",
] as const;

function isDescribedTable(value: unknown): value is DescribedTable {
  if (!isRecord(value)) return false;
  const { name, exportName } = value;
  return (
    typeof name === "string" &&
    typeof exportName === "string" &&
    tableArrays.every((key) => Array.isArray(value[key]))
  );
}

/** A package's `schema:describe` output, refused unless it has the expected shape. */
export function parseDescription(text: string, origin: string): Description {
  const value: unknown = JSON.parse(text);
  if (isRecord(value)) {
    const { migrations, tables } = value;
    if (
      Array.isArray(migrations) &&
      migrations.every((name) => typeof name === "string") &&
      Array.isArray(tables) &&
      tables.every(isDescribedTable)
    ) {
      return { migrations, tables };
    }
  }
  throw new Error(`${origin} schema:describe printed an unexpected shape`);
}

function scanSourceFiles(patterns: readonly string[]): string[] {
  const files: string[] = [];
  for (const pattern of patterns) {
    files.push(
      ...[...new Bun.Glob(pattern).scanSync(repositoryRoot)]
        .filter((file) => !/\.test(Utils)?\.ts$/.test(file))
        .sort(),
    );
  }
  return files;
}

function describe(source: DrizzleDatabaseSource): Description {
  const extraFiles = scanSourceFiles(source.extraSchemaSources ?? []).map(
    (file) => resolve(repositoryRoot, file),
  );
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "run",
      "--silent",
      "schema:describe",
      ...extraFiles,
    ],
    cwd: resolve(repositoryRoot, source.packageDirectory),
    stderr: "inherit",
    stdout: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`${source.packageDirectory} schema:describe failed`);
  }
  return parseDescription(result.stdout.toString(), source.packageDirectory);
}

function allSourcePatterns(
  source: Pick<DatabaseSource, "sources" | "extraSchemaSources">,
): readonly string[] {
  return [...source.sources, ...(source.extraSchemaSources ?? [])];
}

async function declaredTables(
  api: TypeScriptApi,
  source: DrizzleDatabaseSource,
): Promise<Map<string, DeclaredTable>> {
  const declared = new Map<string, DeclaredTable>();
  for (const file of scanSourceFiles(allSourcePatterns(source))) {
    const text = readFileSync(resolve(repositoryRoot, file), "utf8");
    for (const table of await schemaComments(api, file, text)) {
      if (declared.has(table.key)) {
        throw new Error(`${table.key} is declared twice (${file})`);
      }
      declared.set(table.key, { ...table, file });
    }
  }
  return declared;
}

function withNote<T extends NamedConstraint>(
  constraint: T,
  comments: ReadonlyMap<string, string>,
  used: Set<string>,
): T & { readonly description: string | null } {
  const note =
    constraint.name === null ? undefined : comments.get(constraint.name);
  if (note !== undefined && constraint.name !== null) used.add(constraint.name);
  return { ...constraint, description: note ?? null };
}

/** Every key the table declares, for checking its `Indexes:` prose. */
function declaredKeys(table: DescribedTable): DeclaredKey[] {
  return [
    ...table.columns
      .filter((column) => column.primaryKey || column.unique)
      .map((column) => ({
        name: column.unique
          ? (column.uniqueName ?? `${table.name}_${column.name}_unique`)
          : null,
        columns: [column.name],
        where: null,
      })),
    ...[...table.primaryKeys, ...table.uniqueConstraints].map((key) => ({
      name: key.name,
      columns: key.columns,
      where: null,
    })),
    ...table.indexes.map((index) => ({
      name: index.name,
      columns: index.columns,
      where: index.where,
    })),
  ];
}

/** One table of the reference: its definition, comments, and source file. */
function referenceTable(
  table: DescribedTable,
  declared: DeclaredTable,
  problems: string[],
) {
  const where = `${declared.file}: ${declared.exportName}`;
  if (declared.comment === "") problems.push(`${where} needs a doc comment`);
  const docs = tableDocs(declared.comment, table.columns);
  const enums = enumDocs(docs.description, table.columns);
  const unknownNames = [...docs.unknownNames, ...enums.unknownNames];
  if (unknownNames.length > 0) {
    problems.push(
      `${where} documents unknown columns: ${unknownNames.join(", ")}`,
    );
  }
  if (enums.invalidItems.length > 0) {
    problems.push(
      `${where} Enums: items are invalid: ${enums.invalidItems.join(", ")}`,
    );
  }
  // A column the table's `Columns:` list documents keeps that note; a comment
  // on its property is then a maintainer's aside, not more documentation.
  const columns = table.columns.map(
    ({ key, uniqueName: _uniqueName, ...column }) => {
      const annotatedEnum = enums.enums.get(column.name);
      if (
        column.enumValues !== null &&
        annotatedEnum !== undefined &&
        (column.enumValues.length !== annotatedEnum.length ||
          column.enumValues.some(
            (value, index) => value !== annotatedEnum[index],
          ))
      ) {
        problems.push(
          `${where} Enums: values for ${column.name} conflict with schema enum`,
        );
      }
      return {
        ...column,
        enumValues: column.enumValues ?? annotatedEnum ?? null,
        description:
          docs.columns.get(column.name) ?? declared.columns.get(key) ?? null,
      };
    },
  );
  const undocumented = columns
    .filter((column) => column.description === null)
    .map((column) => column.name);
  if (undocumented.length > 0) {
    problems.push(
      `${where} leaves columns undocumented: ${undocumented.join(", ")}`,
    );
  }
  const unmatched = unmatchedIndexItems(
    declared.comment,
    table.columns,
    declaredKeys(table),
  );
  if (unmatched.length > 0) {
    problems.push(
      `${where} Indexes: items name no declared key: ${unmatched.join(", ")}`,
    );
  }
  const used = new Set<string>();
  const constraints = declared.constraints;
  const reference = {
    name: table.name,
    kind: table.kind ?? "table",
    source: declared.file,
    description: enums.description,
    columns,
    primaryKeys: table.primaryKeys.map((key) =>
      withNote(key, constraints, used),
    ),
    uniqueConstraints: table.uniqueConstraints.map((constraint) =>
      withNote(constraint, constraints, used),
    ),
    indexes: table.indexes.map((index) => withNote(index, constraints, used)),
    foreignKeys: table.foreignKeys.map((key) =>
      withNote(key, constraints, used),
    ),
    checks: table.checks.map((check) => withNote(check, constraints, used)),
    ...(table.ddl === undefined ? {} : { ddl: table.ddl }),
  };
  const stray = [...constraints.keys()].filter((name) => !used.has(name));
  if (stray.length > 0) {
    problems.push(
      `${where} comments name no index or constraint: ${stray.join(", ")}`,
    );
  }
  return reference;
}

/**
 * The reference document for one database, from its described tables and the
 * tables its schema modules declare. Every problem is collected and reported
 * together: a table without a doc comment, a comment naming a column or
 * constraint the table lacks, and a table on only one side.
 */
export function buildReference(
  source: Pick<
    DatabaseSource,
    "id" | "title" | "sources" | "extraSchemaSources" | "output"
  >,
  description: Description,
  declared: ReadonlyMap<string, DeclaredTable>,
): string {
  const matched = new Set<string>();
  const problems: string[] = [];
  const tables = description.tables.flatMap((table) => {
    const key = table.exportName.endsWith("_DDL")
      ? table.exportName
      : table.name;
    const declaration = declared.get(key);
    if (declaration === undefined) {
      problems.push(
        `${table.name} is not declared in ${allSourcePatterns(source).join(", ")}`,
      );
      return [];
    }
    matched.add(key);
    return [referenceTable(table, declaration, problems)];
  });
  for (const table of declared.values()) {
    if (!matched.has(table.key)) {
      problems.push(`${table.file}: ${table.exportName} is not in the schema`);
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `${source.output} cannot be generated:\n${problems.join("\n")}`,
    );
  }
  const reference = {
    database: source.id,
    title: source.title,
    migrations: description.migrations,
    tables: tables.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    ),
  };
  return `${JSON.stringify(reference, null, 2)}\n`;
}

async function renderReference(
  api: TypeScriptApi,
  source: DatabaseSource,
): Promise<string> {
  if (source.kind === "rust") {
    const { description, declared } = loadRustSchema(repositoryRoot, source);
    return buildReference(source, description, declared);
  }
  return buildReference(
    source,
    describe(source),
    await declaredTables(api, source),
  );
}

/**
 * Writes one source's reference, or in check mode reports whether the
 * committed one is current. Returns the output path when it is stale.
 */
async function syncReference(
  api: TypeScriptApi,
  source: DatabaseSource,
  check: boolean,
): Promise<string | null> {
  const expected = await renderReference(api, source);
  const file = Bun.file(resolve(repositoryRoot, source.output));
  if (!check) {
    await Bun.write(file, expected);
    console.log(`Generated ${relative(repositoryRoot, file.name ?? "")}`);
    return null;
  }
  const actual = (await file.exists()) ? await file.text() : undefined;
  return actual === expected ? null : source.output;
}

async function main(argumentsList: readonly string[]): Promise<void> {
  const check = argumentsList[0] === "--check";
  if (argumentsList.length > 1 || (argumentsList.length === 1 && !check)) {
    throw new Error(
      "Usage: bun scripts/docs/generateDatabaseReference.ts [--check]",
    );
  }
  const stale: string[] = [];
  const failures: string[] = [];
  // Every source is rendered before failing, so one run reports the problems
  // of both databases.
  await withTypeScript(async (api) => {
    for (const source of databaseSources) {
      try {
        const output = await syncReference(api, source, check);
        if (output !== null) stale.push(output);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
  });
  if (failures.length > 0) throw new Error(failures.join("\n\n"));
  if (stale.length > 0) {
    console.error(
      `${stale.join(", ")} stale; run \`bun run generate:database-reference\` and commit the result.`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
