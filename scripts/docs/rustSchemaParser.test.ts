import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tokenizeRust } from "./rustLexer";
import { parseRustMigrations } from "./rustMigrationsParser";
import { loadRustSchema } from "./rustSchemaDescribe";
import {
  parseRustTableGroupRegistry,
  parseRustTableModule,
} from "./rustSchemaParser";
import { describeRustTable, parseCreateIndexDdl } from "./sqliteDdlDescribe";

const sampleModule = `
//! Sample tables.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Example table with enum and partial index.
///
/// Columns:
/// - \`id\`: Row identifier.
/// - \`mode\`: Allowed operating mode.
/// - \`tag\`: Optional tag.
///
/// Enums:
/// - \`mode\`: \`read\`, \`write\`
const EXAMPLE_ITEMS: TableDefinition = TableDefinition {
    name: "example_items",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "example_items" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "mode" TEXT NOT NULL DEFAULT 'read',
  "tag" TEXT UNIQUE
)"#,
    indexes: &[
        // Only tagged rows are indexed.
        r#"CREATE INDEX IF NOT EXISTS "example_items_tag_idx" ON "example_items" ("tag") WHERE "tag" IS NOT NULL"#,
    ],
    required_columns: &["mode"],
};

/// Virtual FTS5 table.
///
/// Columns:
/// - \`body\`: Indexed body text.
const EXAMPLE_FTS: TableDefinition = TableDefinition {
    name: "example_fts",
    kind: TableKind::Virtual,
    category: TableCategory::Fts5Virtual,
    create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "example_fts" USING fts5(
  body,
  content='example_items',
  tokenize='trigram remove_diacritics 1'
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    EXAMPLE_ITEMS,
    EXAMPLE_FTS,
];
`;

describe("parseRustTableModule", () => {
  test("parses TableDefinition consts, doc comments, and index comments", () => {
    const tables = parseRustTableModule("example.rs", sampleModule);
    expect(tables).toHaveLength(2);
    expect(tables[0]).toMatchObject({
      exportName: "EXAMPLE_ITEMS",
      name: "example_items",
      kind: "table",
      indexes: [
        {
          comment: "Only tagged rows are indexed.",
        },
      ],
    });
    expect(tables[0]?.docComment).toContain(
      "Enums:\n- `mode`: `read`, `write`",
    );
    expect(tables[1]).toMatchObject({
      exportName: "EXAMPLE_FTS",
      name: "example_fts",
      kind: "virtual",
      indexes: [],
    });
  });

  test("rejects TableDefinition const omitted from TABLES", () => {
    const broken = sampleModule.replace("    EXAMPLE_FTS,\n", "");
    expect(() => parseRustTableModule("broken.rs", broken)).toThrow(
      "EXAMPLE_FTS is not listed in TABLES",
    );
  });

  test("rejects trailing comment without index DDL", () => {
    const broken = sampleModule.replace(
      '        r#"CREATE INDEX IF NOT EXISTS "example_items_tag_idx" ON "example_items" ("tag") WHERE "tag" IS NOT NULL"#,\n',
      "",
    );
    expect(() => parseRustTableModule("broken.rs", broken)).toThrow(
      "trailing comment without index DDL",
    );
  });
});

describe("parseRustTableGroupRegistry", () => {
  test("parses registered modules and rejects unregistered mods", () => {
    const ok = `
//! Registry.
mod alpha;
mod beta;
use super::TableDefinition;
pub(in crate::schema) const TABLE_GROUPS: &[&[TableDefinition]] = &[
    alpha::TABLES,
    beta::TABLES,
];
`;
    expect(parseRustTableGroupRegistry("mod.rs", ok)).toEqual([
      "alpha",
      "beta",
    ]);
    const missing = ok.replace("    beta::TABLES,\n", "");
    expect(() => parseRustTableGroupRegistry("mod.rs", missing)).toThrow(
      "mod beta is not registered in TABLE_GROUPS",
    );
  });
});

describe("parseRustMigrations", () => {
  const baseline = `
pub const LOCAL_SCHEMA_BASELINE_VERSION: u32 = 1;
pub const LOCAL_SCHEMA_BASELINE_NAME: &str = "baseline";
`;
  const registry = `
pub const CANONICAL_LOCAL_SCHEMA_MIGRATIONS: &[LocalMigrationSpec] = &[
    LocalMigrationSpec { version: 2, name: "step_two" },
    LocalMigrationSpec { version: 3, name: "step_three" },
];
pub const LOCAL_SCHEMA_LATEST_VERSION: u32 = 3;
`;

  test("returns baseline followed by ordered migration names", () => {
    expect(
      parseRustMigrations("baseline.rs", baseline, "registry.rs", registry),
    ).toEqual(["baseline", "step_two", "step_three"]);
  });

  test("rejects non-consecutive migration versions or mismatched latest version", () => {
    expect(() =>
      parseRustMigrations(
        "baseline.rs",
        baseline,
        "registry.rs",
        registry.replace("version: 3", "version: 4"),
      ),
    ).toThrow("expected migration version 3, found 4");
    expect(() =>
      parseRustMigrations(
        "baseline.rs",
        baseline,
        "registry.rs",
        registry.replace("= 3;", "= 4;"),
      ),
    ).toThrow(
      "LOCAL_SCHEMA_LATEST_VERSION (4) does not match last migration (3)",
    );
  });
});

describe("describeRustTable & parseCreateIndexDdl", () => {
  test("describes regular and FTS5 virtual tables from DDL", () => {
    const [regular, virtualTable] = parseRustTableModule(
      "example.rs",
      sampleModule,
    );
    if (regular === undefined || virtualTable === undefined) {
      throw new Error("Expected two parsed tables");
    }
    const described = describeRustTable(regular);
    expect(described.columns).toEqual([
      {
        key: "id",
        name: "id",
        type: "text",
        notNull: true,
        default: null,
        primaryKey: true,
        unique: false,
        uniqueName: null,
        enumValues: null,
      },
      {
        key: "mode",
        name: "mode",
        type: "text",
        notNull: true,
        default: "'read'",
        primaryKey: false,
        unique: false,
        uniqueName: null,
        enumValues: null,
      },
      {
        key: "tag",
        name: "tag",
        type: "text",
        notNull: false,
        default: null,
        primaryKey: false,
        unique: true,
        uniqueName: null,
        enumValues: null,
      },
    ]);
    expect(described.indexes).toEqual([
      {
        name: "example_items_tag_idx",
        unique: false,
        columns: ["tag"],
        where: '"tag" IS NOT NULL',
        method: null,
      },
    ]);

    const describedVirtual = describeRustTable(virtualTable);
    expect(describedVirtual.kind).toBe("virtual");
    expect(describedVirtual.columns.map((column) => column.name)).toEqual([
      "body",
    ]);
  });

  test("parses expression indexes and descending columns without stripping expressions", () => {
    const parsed = parseCreateIndexDdl(
      `CREATE INDEX IF NOT EXISTS "stages_key_idx" ON "stages" (json_extract(CASE WHEN json_valid("current_json") THEN "current_json" END, '$.key'), "complete", "after_version" desc)`,
    );
    expect(parsed).toEqual({
      name: "stages_key_idx",
      table: "stages",
      unique: false,
      columns: [
        `json_extract(CASE WHEN json_valid("current_json") THEN "current_json" END, '$.key')`,
        "complete",
        '"after_version" desc',
      ],
      where: null,
    });
  });

  test("loadRustSchema rejects an unregistered table file", () => {
    const dir = mkdtempSync(join(tmpdir(), "rust-schema-test-"));
    try {
      writeFileSync(
        join(dir, "mod.rs"),
        "mod example;\nuse super::TableDefinition;\npub(in crate::schema) const TABLE_GROUPS: &[&[TableDefinition]] = &[example::TABLES];\n",
      );
      writeFileSync(join(dir, "example.rs"), sampleModule);
      writeFileSync(join(dir, "unregistered.rs"), sampleModule);
      writeFileSync(
        join(dir, "baseline.rs"),
        'pub const LOCAL_SCHEMA_BASELINE_VERSION: u32 = 1;\npub const LOCAL_SCHEMA_BASELINE_NAME: &str = "baseline";\n',
      );
      writeFileSync(
        join(dir, "registry.rs"),
        "pub const CANONICAL_LOCAL_SCHEMA_MIGRATIONS: &[LocalMigrationSpec] = &[];\npub const LOCAL_SCHEMA_LATEST_VERSION: u32 = 1;\n",
      );
      expect(() =>
        loadRustSchema(dir, {
          tableRegistry: "mod.rs",
          sources: ["*.rs"],
          baselineMigrationsSource: "baseline.rs",
          migrationsRegistrySource: "registry.rs",
        }),
      ).toThrow("is not registered in mod.rs TABLE_GROUPS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects unsupported CREATE TABLE clauses instead of dropping them", () => {
    expect(() =>
      describeRustTable({
        exportName: "CONFLICT_PK",
        name: "conflict_pk",
        kind: "table",
        createSql: `CREATE TABLE IF NOT EXISTS "conflict_pk" (\n  "a" TEXT NOT NULL,\n  "b" TEXT NOT NULL,\n  PRIMARY KEY ("a", "b") ON CONFLICT REPLACE\n)`,
        indexes: [],
        docComment: "",
      }),
    ).toThrow("Unsupported CREATE TABLE clause in conflict_pk");
  });
});

describe("tokenizeRust", () => {
  test("handles char/byte literals, lifetimes, escapes, raw strings, and nested comments", () => {
    const tokens = tokenizeRust(
      "sample.rs",
      [
        "//! inner doc ignored",
        "//// regular comment, not doc",
        "/// outer doc",
        "/* outer /* nested */ comment */",
        `const A: char = '"';`,
        `const B: u8 = b'"';`,
        `const C: char = '\\'';`,
        `const S: &'static str = "a\\x41\\u{1f600}\\\n  b";`,
        `const R: &str = r##"quote "# inside"##;`,
      ].join("\n"),
    );
    expect(
      tokens
        .filter((token) =>
          ["doc", "comment", "char", "string"].includes(token.kind),
        )
        .map((token) => [token.kind, token.value]),
    ).toEqual([
      ["comment", "// regular comment, not doc"],
      ["doc", "outer doc"],
      ["char", '"'],
      ["char", '"'],
      ["char", "'"],
      ["string", "aA\u{1f600}b"],
      ["string", 'quote "# inside'],
    ]);
  });
});
