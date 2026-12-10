import { describe, expect, test } from "bun:test";
import { createTextRenderer } from "../apiReference/richText";
import { docText, summarySentence } from "./docText";
import {
  createDatabaseReference,
  groupAnchor,
  groupTitle,
  tablePath,
} from "./referencePages";

function column(name: string, overrides: Record<string, unknown> = {}) {
  return {
    name,
    type: "text",
    notNull: true,
    default: null,
    primaryKey: false,
    unique: false,
    enumValues: null,
    description: null,
    ...overrides,
  };
}

function table(name: string, source: string, overrides = {}) {
  return {
    name,
    kind: "table",
    source,
    description: `The ${name} table. More detail.\n\nIndexes:\n- one\n  wrapped`,
    columns: [column("id", { primaryKey: true })],
    primaryKeys: [],
    uniqueConstraints: [],
    indexes: [],
    foreignKeys: [],
    checks: [],
    ...overrides,
  };
}

const document = JSON.stringify({
  database: "postgres",
  title: "API Postgres",
  migrations: ["0000_baseline", "0001_next"],
  tables: [
    table("blobs", "packages/api-shared/src/schema/blobs.ts", {
      columns: [
        column("id", { primaryKey: true, default: "gen_random_uuid()" }),
        column("user_id", { description: "Owner. A blob is stored once." }),
      ],
      foreignKeys: [
        {
          name: "blobs_user_fk",
          columns: ["user_id"],
          foreignTable: "users",
          foreignColumns: ["id"],
          onDelete: "cascade",
          onUpdate: "no action",
          description: null,
        },
      ],
    }),
    table("users", "packages/api-shared/src/schema/users.ts", {
      primaryKeys: [{ name: "users_pk", columns: ["id"], description: null }],
    }),
    table("blob_stages", "packages/api-shared/src/schema/blobs.ts"),
  ],
});

const glossary = [
  { path: "/docs/glossary/content/", markdown: "## Blob\n\nA blob." },
];

describe("createDatabaseReference", () => {
  const reference = createDatabaseReference(document, glossary);

  test("groups tables by declaring module, titled and sorted", () => {
    expect(
      reference.groups.map((group) => [
        group.title,
        group.anchor,
        group.tables.map(({ table }) => table.name),
      ]),
    ).toEqual([
      ["Blobs", "blobs", ["blob_stages", "blobs"]],
      ["Users", "users", ["users"]],
    ]);
    expect(reference.groups[0]?.tables[0]?.summary).toEqual([
      { kind: "text", text: "The blob_stages table." },
    ]);
  });

  test("builds a table page with flags, references, and neighbours", () => {
    const page = reference.tablePage("blobs");
    expect(page.columns.map(({ flags }) => flags)).toEqual([
      ["primary key", "not null", "default gen_random_uuid()"],
      ["not null"],
    ]);
    expect(page.columns[1]?.references.map((key) => key.foreignTable)).toEqual([
      "users",
    ]);
    expect(page.constraints).toMatchObject([
      { label: "Foreign key", detail: "on delete cascade" },
    ]);
    expect(page.neighbours.previous?.name).toBe("blob_stages");
    expect(page.neighbours.next?.name).toBe("users");
    expect(reference.tablePage("users").referencedBy).toMatchObject([
      { table: "blobs" },
    ]);
  });

  test("a single-column primary key flags its column, not a constraint", () => {
    const page = reference.tablePage("users");
    expect(page.columns[0]?.flags).toContain("primary key");
    expect(page.constraints).toEqual([]);
  });

  test("leads with the first paragraph and links a term once per page", () => {
    const page = reference.tablePage("blobs");
    expect(page.lead).toHaveLength(1);
    expect(page.details).toEqual([
      { kind: "paragraph", text: [{ kind: "text", text: "Indexes:" }] },
      { kind: "list", items: [[{ kind: "text", text: "one wrapped" }]] },
    ]);
    const terms = [page.lead, ...page.columns.map((row) => row.description)]
      .flat()
      .flatMap((block) => (block.kind === "paragraph" ? block.text : []))
      .filter((part) => part.kind === "term");
    expect(terms).toEqual([
      { kind: "term", text: "blobs", href: "/docs/glossary/content/#blob" },
    ]);
  });

  test("refuses an unknown table and a malformed document", () => {
    expect(() => reference.tablePage("missing")).toThrow("No postgres table");
    expect(() => createDatabaseReference("{}", glossary)).toThrow(
      "Not a database schema reference document",
    );
  });
});

describe("helpers", () => {
  test("module names read as group titles and anchors", () => {
    expect(
      groupTitle(
        "packages/client-sdk/src/data/sqlite/schema/documentLoroWindowSchema.ts",
      ),
    ).toBe("Document Loro window");
    expect(
      groupTitle(
        "packages/core/crates/tearleads-client/src/schema/tables/document_loro_windows.rs",
      ),
    ).toBe("Document Loro windows");
    expect(
      groupTitle(
        "packages/core/crates/tearleads-client/src/schema/tables/organization_read_models.rs",
      ),
    ).toBe("Organization read models");
    expect(groupTitle("packages/loro/src/server/schema.ts")).toBe(
      "Documents and updates",
    );
    expect(
      groupAnchor("packages/api-shared/src/schema/blobContentKeys.ts"),
    ).toBe("blob-content-keys");
    expect(
      groupAnchor(
        "packages/core/crates/tearleads-client/src/schema/tables/document_loro_windows.rs",
      ),
    ).toBe("document-loro-windows");
    expect(tablePath("sqlite", "documents")).toBe(
      "/docs/database/sqlite/documents/",
    );
  });

  test("the summary is the first sentence of the first paragraph", () => {
    expect(summarySentence("Stores `a.b` rows. Then more.\n\nLater.")).toBe(
      "Stores `a.b` rows.",
    );
    expect(summarySentence("No full stop")).toBe("No full stop");
    expect(summarySentence("Holds `a. B` rows. Then more.")).toBe(
      "Holds `a. B` rows.",
    );
    expect(summarySentence("Keys, e.g. Foo, stay here. More.")).toBe(
      "Keys, e.g. Foo, stay here.",
    );
  });

  test("doc text splits prose from a list that follows it", () => {
    const render = createTextRenderer([]);
    expect(docText(render, "Lead\n- a\n- `b`")).toEqual([
      { kind: "paragraph", text: [{ kind: "text", text: "Lead" }] },
      {
        kind: "list",
        items: [[{ kind: "text", text: "a" }], [{ kind: "code", text: "b" }]],
      },
    ]);
    expect(docText(render, null)).toEqual([]);
  });

  test("doc text ends a list at an unindented line", () => {
    const render = createTextRenderer([]);
    expect(docText(render, "- a\n  wrapped\n- b\nAfter.")).toEqual([
      {
        kind: "list",
        items: [
          [{ kind: "text", text: "a wrapped" }],
          [{ kind: "text", text: "b" }],
        ],
      },
      { kind: "paragraph", text: [{ kind: "text", text: "After." }] },
    ]);
  });
});
