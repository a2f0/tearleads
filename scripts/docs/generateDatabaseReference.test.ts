import { describe, expect, test } from "bun:test";
import {
  buildReference,
  type DeclaredTable,
  type Description,
  parseDescription,
} from "./generateDatabaseReference";

const source = {
  id: "postgres",
  title: "API Postgres",
  sources: ["schema/*.ts"],
  output: "generated/database/postgres.json",
} as const;

function column(key: string, name: string) {
  return {
    key,
    name,
    type: "text",
    notNull: true,
    default: null,
    primaryKey: false,
    unique: false,
    uniqueName: null as string | null,
    enumValues: null,
  };
}

function described(name: string, exportName = name) {
  return {
    exportName,
    name,
    columns: [column("storageKey", "storage_key"), column("sha256", "sha256")],
    primaryKeys: [],
    uniqueConstraints: [],
    indexes: [
      {
        name: `${name}_storage_key_idx`,
        unique: true,
        columns: ["storage_key"],
        where: null,
        method: "btree",
      },
    ],
    foreignKeys: [],
    checks: [],
  };
}

function declared(
  key: string,
  comment: string,
  overrides: Partial<DeclaredTable> = {},
): DeclaredTable {
  return {
    key,
    exportName: key,
    comment,
    columns: new Map(),
    constraints: new Map(),
    file: `schema/${key}.ts`,
    ...overrides,
  };
}

function build(description: Description, tables: readonly DeclaredTable[]) {
  return JSON.parse(
    buildReference(
      source,
      description,
      new Map(tables.map((table) => [table.key, table])),
    ),
  );
}

describe("buildReference", () => {
  test("joins described tables with their comments, sorted by name", () => {
    const reference = build(
      { migrations: ["0000_baseline"], tables: [described("blobs")] },
      [
        declared("blobs", "Stored blobs.\n\nColumns:\n- `storageKey`: Where.", {
          // The Columns list wins over a property comment's aside.
          columns: new Map([
            ["sha256", "Digest."],
            ["storageKey", "Aside."],
          ]),
          constraints: new Map([["blobs_storage_key_idx", "One per key."]]),
        }),
      ],
    );
    expect(reference).toMatchObject({
      database: "postgres",
      migrations: ["0000_baseline"],
      tables: [
        {
          name: "blobs",
          source: "schema/blobs.ts",
          description: "Stored blobs.",
          columns: [
            { name: "storage_key", description: "Where." },
            { name: "sha256", description: "Digest." },
          ],
          indexes: [{ description: "One per key." }],
        },
      ],
    });
    expect(reference.tables[0].columns[0]).not.toHaveProperty("key");
    expect(reference.tables[0].columns[0]).not.toHaveProperty("uniqueName");
  });

  test("reports every problem at once", () => {
    const description = {
      migrations: [],
      tables: [
        described("blobs"),
        described("stages"),
        described("undeclared"),
      ],
    };
    expect(() =>
      build(description, [
        declared("blobs", "", {
          columns: new Map([
            ["storageKey", "Where."],
            ["sha256", "Digest."],
          ]),
          constraints: new Map([["blobs_gone_idx", "Stale."]]),
        }),
        declared(
          "stages",
          [
            "Stages.",
            "",
            "Columns:",
            "- `missing`: Gone.",
            "- `storageKey`: Where.",
            "",
            "Indexes:",
            "- `storageKey` is unique.",
            "- `sha256` supports digest lookups.",
          ].join("\n"),
        ),
        declared("LEDGER_DDL", "A raw table nothing described."),
      ]),
    ).toThrow(
      [
        "generated/database/postgres.json cannot be generated:",
        "schema/blobs.ts: blobs needs a doc comment",
        "schema/blobs.ts: blobs comments name no index or constraint: blobs_gone_idx",
        "schema/stages.ts: stages documents unknown columns: missing",
        "schema/stages.ts: stages leaves columns undocumented: sha256",
        "schema/stages.ts: stages Indexes: items name no declared key: `sha256`",
        "undeclared is not declared in schema/*.ts",
        "schema/LEDGER_DDL.ts: LEDGER_DDL is not in the schema",
      ].join("\n"),
    );
  });

  describe("Indexes: items", () => {
    // One of every kind of key: a column-level primary key and unique key, a
    // table-level unique constraint, a partial index, and (on `pairs`) a
    // table-level primary key.
    const description = {
      migrations: [],
      tables: [
        {
          ...described("keys"),
          columns: [
            { ...column("id", "id"), primaryKey: true },
            { ...column("email", "email"), unique: true },
            {
              ...column("handle", "handle"),
              unique: true,
              uniqueName: "keys_custom_handle_key",
            },
            column("orgId", "org_id"),
            column("slot", "slot"),
          ],
          uniqueConstraints: [
            { name: "keys_org_slot_unique", columns: ["org_id", "slot"] },
          ],
          indexes: [
            {
              name: "keys_slot_idx",
              unique: false,
              columns: ["slot"],
              where: "slot is not null",
              method: "btree",
            },
          ],
        },
        {
          ...described("pairs"),
          columns: [column("a", "a"), column("b", "b")],
          primaryKeys: [{ name: "pairs_pkey", columns: ["a", "b"] }],
          indexes: [],
        },
      ],
    };

    function buildWith(keysItems: string[], pairsItems: string[]) {
      return build(description, [
        declared(
          "keys",
          [
            "Keys.",
            "",
            "Columns:",
            "- `id` / `email` / `handle` / `orgId` / `slot`: Fields.",
            "",
            "Indexes:",
            ...keysItems,
          ].join("\n"),
        ),
        declared(
          "pairs",
          ["Pairs.", "", "Columns:", "- `a` / `b`: Fields.", "", "Indexes:"]
            .concat(pairsItems)
            .join("\n"),
        ),
      ]);
    }

    test("match every kind of declared key", () => {
      expect(() =>
        buildWith(
          [
            "- `id` is the primary key.",
            "- `email` is unique.",
            "- `keys_email_unique` names it by Drizzle's default name.",
            "- `keys_custom_handle_key` names a custom column unique key.",
            "- `(orgId, slot)` is unique.",
            "- `slot where slot is not null` serves slot scans.",
          ],
          ["- `(a, b)` is the primary key."],
        ),
      ).not.toThrow();
    });

    test("report missing, wrong, or extra predicates, wrong column order, and wrong unique names", () => {
      expect(() =>
        buildWith(
          [
            "- `slot` serves slot scans.",
            "- `slot where slot is null` inverts the predicate.",
            "- `email where email is not null` adds a predicate to a non-partial key.",
            "- `keys_handle_unique` guesses the default name for a custom unique key.",
            "- `(slot, orgId)` is unique.",
          ],
          ["- `(b, a)` is the primary key."],
        ),
      ).toThrow(
        [
          "schema/keys.ts: keys Indexes: items name no declared key: `slot`, `slot where slot is null`, `email where email is not null`, `keys_handle_unique`, `(slot, orgId)`",
          "schema/pairs.ts: pairs Indexes: items name no declared key: `(b, a)`",
        ].join("\n"),
      );
    });
  });

  test("matches a raw DDL table by its export name", () => {
    const reference = build(
      { migrations: [], tables: [described("ledger", "LEDGER_DDL")] },
      [
        declared(
          "LEDGER_DDL",
          "The ledger.\n\nColumns:\n- `storage_key` / `sha256`: Its keys.",
        ),
      ],
    );
    expect(reference.tables[0]).toMatchObject({
      name: "ledger",
      description: "The ledger.",
    });
  });

  test("applies Enums annotations and rejects invalid or conflicting enums", () => {
    const reference = build(
      { migrations: [], tables: [described("targets")] },
      [
        declared(
          "targets",
          [
            "Targets.",
            "",
            "Columns:",
            "- `storage_key` / `sha256`: Fields.",
            "",
            "Enums:",
            "- `storage_key`: `link`, `unlink`",
          ].join("\n"),
        ),
      ],
    );
    expect(reference.tables[0].description).toBe("Targets.");
    expect(reference.tables[0].columns[0].enumValues).toEqual([
      "link",
      "unlink",
    ]);

    const withSchemaEnum = {
      ...described("targets"),
      columns: [
        { ...column("storageKey", "storage_key"), enumValues: ["link"] },
        column("sha256", "sha256"),
      ],
    };
    expect(() =>
      build({ migrations: [], tables: [withSchemaEnum] }, [
        declared(
          "targets",
          [
            "Targets.",
            "",
            "Columns:",
            "- `storage_key` / `sha256`: Fields.",
            "",
            "Enums:",
            "- `storage_key`: `link`, `unlink`",
          ].join("\n"),
        ),
      ]),
    ).toThrow(
      "schema/targets.ts: targets Enums: values for storage_key conflict with schema enum",
    );
  });
});

describe("parseDescription", () => {
  test("accepts the describe output's shape", () => {
    const text = JSON.stringify({
      migrations: ["a"],
      tables: [described("t")],
    });
    expect(parseDescription(text, "pkg").tables[0]?.name).toBe("t");
  });

  test("refuses any other shape", () => {
    for (const value of [
      [],
      { migrations: [1], tables: [] },
      { migrations: [], tables: [{ name: "t", exportName: "t" }] },
    ]) {
      expect(() => parseDescription(JSON.stringify(value), "pkg")).toThrow(
        "pkg schema:describe printed an unexpected shape",
      );
    }
  });
});
