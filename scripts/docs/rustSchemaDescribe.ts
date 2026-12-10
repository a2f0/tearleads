/**
 * Loads Tearleads' canonical Rust SQLite schema catalog and migration registry
 * without invoking `cargo`, producing both the `Description` (tables, columns,
 * keys, indexes, DDL, migrations) and the `DeclaredTable` doc-comment map
 * consumed by `buildReference`.
 */
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseRustMigrations } from "./rustMigrationsParser";
import {
  type ParsedRustTable,
  parseRustTableGroupRegistry,
  parseRustTableModule,
} from "./rustSchemaParser";
import type { DeclaredTable, DescribedTable, Description } from "./schemaTypes";
import { describeRustTable, parseCreateIndexDdl } from "./sqliteDdlDescribe";

export interface RustSchemaConfig {
  readonly tableRegistry: string;
  readonly sources: readonly string[];
  readonly baselineMigrationsSource: string;
  readonly migrationsRegistrySource: string;
}

export interface LoadedRustSchema {
  readonly description: Description;
  readonly declared: Map<string, DeclaredTable>;
}

function scanRustTableFiles(
  repositoryRoot: string,
  patterns: readonly string[],
): string[] {
  const files: string[] = [];
  for (const pattern of patterns) {
    files.push(
      ...[...new Bun.Glob(pattern).scanSync(repositoryRoot)]
        .filter((file) => basename(file) !== "mod.rs")
        .sort(),
    );
  }
  return files;
}

function assertRegistryMatchesFiles(
  tableRegistry: string,
  patterns: readonly string[],
  registeredModules: ReadonlySet<string>,
  files: readonly string[],
): void {
  const fileModules = new Set<string>();
  for (const file of files) {
    const stem = basename(file, ".rs");
    fileModules.add(stem);
    if (!registeredModules.has(stem)) {
      throw new Error(
        `${file} is not registered in ${tableRegistry} TABLE_GROUPS`,
      );
    }
  }
  for (const modName of registeredModules) {
    if (!fileModules.has(modName)) {
      throw new Error(
        `${tableRegistry} registers ${modName}, but no matching file was matched by ${patterns.join(", ")}`,
      );
    }
  }
}

function indexComments(table: ParsedRustTable): Map<string, string> {
  const constraints = new Map<string, string>();
  for (const index of table.indexes) {
    if (index.comment !== null) {
      constraints.set(parseCreateIndexDdl(index.sql).name, index.comment);
    }
  }
  return constraints;
}

/**
 * Reads every registered Rust SQLite table module, verifies it matches
 * `schema/tables/mod.rs`'s `TABLE_GROUPS` 1-to-1, describes each table via
 * `bun:sqlite` + DDL parsing, and extracts all doc comments and index notes.
 */
export function loadRustSchema(
  repositoryRoot: string,
  config: RustSchemaConfig,
): LoadedRustSchema {
  const registryText = readFileSync(
    resolve(repositoryRoot, config.tableRegistry),
    "utf8",
  );
  const registeredModules = new Set(
    parseRustTableGroupRegistry(config.tableRegistry, registryText),
  );
  const files = scanRustTableFiles(repositoryRoot, config.sources);
  assertRegistryMatchesFiles(
    config.tableRegistry,
    config.sources,
    registeredModules,
    files,
  );

  const migrations = parseRustMigrations(
    config.baselineMigrationsSource,
    readFileSync(
      resolve(repositoryRoot, config.baselineMigrationsSource),
      "utf8",
    ),
    config.migrationsRegistrySource,
    readFileSync(
      resolve(repositoryRoot, config.migrationsRegistrySource),
      "utf8",
    ),
  );

  const tables: DescribedTable[] = [];
  const declared = new Map<string, DeclaredTable>();
  for (const file of files) {
    const text = readFileSync(resolve(repositoryRoot, file), "utf8");
    for (const parsed of parseRustTableModule(file, text)) {
      if (declared.has(parsed.name)) {
        throw new Error(`${parsed.name} is declared twice (${file})`);
      }
      tables.push(describeRustTable(parsed));
      declared.set(parsed.name, {
        key: parsed.name,
        exportName: parsed.exportName,
        comment: parsed.docComment,
        columns: new Map(),
        constraints: indexComments(parsed),
        file,
      });
    }
  }

  return { description: { migrations, tables }, declared };
}
