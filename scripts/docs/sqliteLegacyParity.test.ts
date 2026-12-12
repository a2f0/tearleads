import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseDescription } from "./generateDatabaseReference";

const repositoryRoot = resolve(import.meta.dir, "../..");

interface ReferenceColumn {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly default: string | null;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  readonly enumValues: readonly string[] | null;
}

interface ReferenceTable {
  readonly name: string;
  readonly kind: "table" | "virtual";
  readonly columns: readonly ReferenceColumn[];
  readonly primaryKeys: readonly { readonly columns: readonly string[] }[];
  readonly uniqueConstraints: readonly {
    readonly columns: readonly string[];
  }[];
  readonly indexes: readonly {
    readonly name: string | null;
    readonly unique: boolean;
    readonly columns: readonly string[];
    readonly where: string | null;
    readonly method: string | null;
    readonly description: string | null;
  }[];
  readonly foreignKeys: readonly Record<string, unknown>[];
  readonly checks: readonly Record<string, unknown>[];
  readonly ddl?: readonly string[];
}

interface ReferenceDocument {
  readonly migrations: readonly string[];
  readonly tables: readonly ReferenceTable[];
}

function effectivePrimaryKeyColumns(table: {
  readonly columns: readonly {
    readonly name: string;
    readonly primaryKey: boolean;
  }[];
  readonly primaryKeys: readonly { readonly columns: readonly string[] }[];
}): readonly string[] {
  if (table.primaryKeys.length > 0) {
    return table.primaryKeys.flatMap((key) => key.columns);
  }
  return table.columns
    .filter((column) => column.primaryKey)
    .map((column) => column.name);
}

/**
 * Keeps the legacy TypeScript Drizzle SQLite schema in `packages/client-sdk`
 * and `packages/app-domain` aligned with the Rust-generated
 * `generated/database/sqlite.json` until Section 3 of #3840 retires the TS schemas.
 */
describe("legacy TS Drizzle SQLite schema parity", () => {
  test("matches Rust-generated generated/database/sqlite.json without drift", () => {
    const extraFiles = [
      ...new Bun.Glob(
        "packages/app-domain/src/document-projectors/*Schema.ts",
      ).scanSync(repositoryRoot),
    ]
      .filter((file) => !/\.test(Utils)?\.ts$/.test(file))
      .sort()
      .map((file) => resolve(repositoryRoot, file));

    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        "run",
        "--silent",
        "schema:describe",
        ...extraFiles,
      ],
      cwd: resolve(repositoryRoot, "packages/client-sdk"),
      stderr: "inherit",
      stdout: "pipe",
    });
    expect(result.exitCode).toBe(0);

    const legacy = parseDescription(
      result.stdout.toString(),
      "packages/client-sdk",
    );
    const canonical = JSON.parse(
      readFileSync(
        resolve(repositoryRoot, "generated/database/sqlite.json"),
        "utf8",
      ),
    ) as ReferenceDocument;

    expect(legacy.migrations).toEqual(canonical.migrations);

    const legacyTables = [...legacy.tables].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    expect(legacyTables.map((table) => table.name)).toEqual(
      canonical.tables.map((table) => table.name),
    );

    for (let index = 0; index < canonical.tables.length; index += 1) {
      const expected = canonical.tables[index];
      const actual = legacyTables[index];
      if (expected === undefined || actual === undefined) {
        throw new Error(`Missing table at index ${index}`);
      }
      expect(actual.kind ?? "table").toBe(expected.kind);
      expect(actual.ddl).toEqual(expected.ddl);
      // Drizzle splits single-column primary keys across column `.primaryKey()`
      // and table `primaryKey(...)`, while canonical SQLite DDL declares them
      // inline; compare effective primary key columns instead of raw placement.
      expect(effectivePrimaryKeyColumns(actual)).toEqual(
        effectivePrimaryKeyColumns(expected),
      );
      expect(actual.uniqueConstraints.map((key) => key.columns)).toEqual(
        expected.uniqueConstraints.map((key) => key.columns),
      );
      expect(
        actual.columns.map(
          ({ key: _k, uniqueName: _u, primaryKey: _p, ...c }) => c,
        ),
      ).toEqual(
        expected.columns.map(({ primaryKey: _p, ...c }) => ({
          name: c.name,
          type: c.type,
          notNull: c.notNull,
          default: c.default,
          unique: c.unique,
          enumValues: c.enumValues,
        })),
      );
      expect(actual.indexes).toEqual(
        expected.indexes.map(({ description: _d, ...idx }) => idx),
      );
      expect(actual.foreignKeys).toHaveLength(0);
      expect(expected.foreignKeys).toHaveLength(0);
      expect(actual.checks).toHaveLength(0);
      expect(expected.checks).toHaveLength(0);
    }
  });

  test("lists the same device-local tables as the Rust backup reader", () => {
    const listed = (path: string, pattern: RegExp): string[] => {
      const body = readFileSync(resolve(repositoryRoot, path), "utf8").match(
        pattern,
      )?.[1];
      if (!body) throw new Error(`No device-local table list in ${path}`);
      return [...body.matchAll(/"([a-z_]+)"/g)].map((match) =>
        String(match[1]),
      );
    };
    const typescript = listed(
      "packages/client-sdk/src/data/sqlite/schema/userDeviceEnrollmentSchema.ts",
      /DEVICE_LOCAL_TABLE_NAMES[^=]*= new Set\(\[([^\]]*)\]/,
    );
    const rust = listed(
      "packages/core/crates/tearleads-engine/src/backup/database.rs",
      /DEVICE_LOCAL_TABLE_NAMES: &\[&str\] = &\[([^\]]*)\]/,
    );
    expect(typescript).toContain("blob_thumbnails");
    expect(rust).toEqual(typescript);
  });
});
