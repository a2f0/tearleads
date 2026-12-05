/**
 * Generates the database schema references the website renders:
 * docs/database/postgres.json (the API's Postgres tables) and
 * docs/database/sqlite.json (the client SDK's SQLite tables).
 *
 * Each owning package describes its tables from their Drizzle definitions
 * (`bun run schema:describe`); this joins that with the comments the schema
 * source writes beside each table, column, and index. `--check` fails when a
 * committed reference is stale.
 */
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { schemaComments, type TableComments } from "./schemaComments";
import { tableDocs } from "./tableDocs";

interface DescribedColumn {
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly default: string | null;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  readonly enumValues: readonly string[] | null;
}

interface NamedConstraint {
  readonly name: string | null;
}

interface DescribedTable {
  readonly exportName: string;
  readonly name: string;
  readonly kind?: "table" | "virtual";
  readonly columns: readonly DescribedColumn[];
  readonly primaryKeys: readonly (NamedConstraint & {
    readonly columns: readonly string[];
  })[];
  readonly uniqueConstraints: readonly (NamedConstraint & {
    readonly columns: readonly string[];
  })[];
  readonly indexes: readonly (NamedConstraint & {
    readonly unique: boolean;
    readonly columns: readonly string[];
    readonly where: string | null;
    readonly method: string | null;
  })[];
  readonly foreignKeys: readonly (NamedConstraint & {
    readonly columns: readonly string[];
    readonly foreignTable: string;
    readonly foreignColumns: readonly string[];
    readonly onDelete: string | null;
    readonly onUpdate: string | null;
  })[];
  readonly checks: readonly (NamedConstraint & {
    readonly expression: string;
  })[];
  readonly ddl?: readonly string[];
}

interface Description {
  readonly migrations: readonly string[];
  readonly tables: readonly DescribedTable[];
}

interface DatabaseSource {
  readonly id: "postgres" | "sqlite";
  readonly title: string;
  readonly packageDirectory: string;
  /** Repository-relative globs of the modules that declare the tables. */
  readonly sources: readonly string[];
  readonly output: string;
}

const repositoryRoot = resolve(import.meta.dir, "../..");

export const databaseSources: readonly DatabaseSource[] = [
  {
    id: "postgres",
    title: "API Postgres",
    packageDirectory: "packages/api-shared",
    sources: [
      "packages/api-shared/src/schema/*.ts",
      "packages/loro/src/server/schema.ts",
    ],
    output: "docs/database/postgres.json",
  },
  {
    id: "sqlite",
    title: "Client SQLite",
    packageDirectory: "packages/client-sdk",
    sources: [
      "packages/client-sdk/src/data/sqlite/schema/*.ts",
      "packages/client-sdk/src/data/sqlite/migrations/migrateLocalSchema.ts",
    ],
    output: "docs/database/sqlite.json",
  },
];

function describe(source: DatabaseSource): Description {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "run", "--silent", "schema:describe"],
    cwd: resolve(repositoryRoot, source.packageDirectory),
    stderr: "inherit",
    stdout: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`${source.packageDirectory} schema:describe failed`);
  }
  return JSON.parse(result.stdout.toString());
}

interface DeclaredTable extends TableComments {
  readonly file: string;
}

function declaredTables(source: DatabaseSource): Map<string, DeclaredTable> {
  const declared = new Map<string, DeclaredTable>();
  for (const pattern of source.sources) {
    const files = [...new Bun.Glob(pattern).scanSync(repositoryRoot)]
      .filter((file) => !/\.test(Utils)?\.ts$/.test(file))
      .sort();
    for (const file of files) {
      const text = readFileSync(resolve(repositoryRoot, file), "utf8");
      for (const table of schemaComments(file, text)) {
        if (declared.has(table.key)) {
          throw new Error(`${table.key} is declared twice (${file})`);
        }
        declared.set(table.key, { ...table, file });
      }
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

/** One table of the reference: its definition, comments, and source file. */
function referenceTable(
  table: DescribedTable,
  declared: DeclaredTable,
  problems: string[],
) {
  const where = `${declared.file}: ${declared.exportName}`;
  if (declared.comment === "") problems.push(`${where} needs a doc comment`);
  const docs = tableDocs(declared.comment, table.columns);
  if (docs.unknownNames.length > 0) {
    problems.push(
      `${where} documents unknown columns: ${docs.unknownNames.join(", ")}`,
    );
  }
  const columns = table.columns.map(({ key, ...column }) => {
    const notes = [docs.columns.get(column.name), declared.columns.get(key)]
      .filter((note) => note !== undefined)
      .join("\n\n");
    return { ...column, description: notes === "" ? null : notes };
  });
  const used = new Set<string>();
  const constraints = declared.constraints;
  const reference = {
    name: table.name,
    kind: table.kind ?? "table",
    source: declared.file,
    description: docs.description,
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

/** The reference document for one database, as committed. */
export function renderReference(source: DatabaseSource): string {
  const description = describe(source);
  const declared = declaredTables(source);
  const matched = new Set<string>();
  const problems: string[] = [];
  const tables = description.tables.flatMap((table) => {
    const key = table.exportName.endsWith("_DDL")
      ? table.exportName
      : table.name;
    const declaration = declared.get(key);
    if (declaration === undefined) {
      problems.push(
        `${table.name} is not declared in ${source.sources.join(", ")}`,
      );
      return [];
    }
    matched.add(key);
    return [referenceTable(table, declaration, problems)];
  });
  const missing = [...declared.values()].filter(
    (table) => !table.key.endsWith("_DDL") && !matched.has(table.key),
  );
  for (const table of missing) {
    problems.push(`${table.file}: ${table.exportName} is not in the schema`);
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

async function main(argumentsList: readonly string[]): Promise<void> {
  const check = argumentsList[0] === "--check";
  if (argumentsList.length > 1 || (argumentsList.length === 1 && !check)) {
    throw new Error(
      "Usage: bun scripts/docs/generateDatabaseReference.ts [--check]",
    );
  }
  const stale: string[] = [];
  for (const source of databaseSources) {
    const expected = renderReference(source);
    const file = Bun.file(resolve(repositoryRoot, source.output));
    if (check) {
      const actual = (await file.exists()) ? await file.text() : undefined;
      if (actual !== expected) stale.push(source.output);
    } else {
      await Bun.write(file, expected);
      console.log(`Generated ${relative(repositoryRoot, file.name ?? "")}`);
    }
  }
  if (stale.length > 0) {
    console.error(
      `${stale.join(", ")} stale; run \`bun run generate:database-reference\` and commit the result.`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
