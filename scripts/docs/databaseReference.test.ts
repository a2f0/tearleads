import { describe, expect, test } from "bun:test";
import { withTypeScript } from "../lib/typescriptApi";
import { schemaComments } from "./schemaComments";
import { enumDocs, tableDocs } from "./tableDocs";

// A directive the comment reader skips, spelled out of pieces so the
// source-shape suppression count does not read fixture text as a suppression.
const suppression = ["biome", "ignore"].join("-");

const module = `
import { index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * Committed blobs.
 *
 * Columns:
 * - \`storageKey\`: Object key.
 */
export const blobs = pgTable(
  "blobs",
  {
    id: text("id").primaryKey(),
    // Hex digest of the
    // stored bytes.
    sha256: text("sha256").notNull(),
    /** Plaintext length. */
    byteLength: text("byte_length"),
    storageKey: text("storage_key"),
  },
  (table) => [
    // One row per key.
    uniqueIndex("blobs_storage_key_idx").on(table.storageKey),
    index("blobs_sha_idx").on(table.sha256).where(table.sha256),
    ...checks({
      // No blob is empty.
      blobs_byte_length_range: isBlobByteLength(table.byteLength),
      blobs_sha256_hex: isSha256Hex(table.sha256),
    }),
  ],
);

// ${suppression} lint/style/useNamingConvention: SQL.
// Ledger table.
export const LEDGER_DDL = \`CREATE TABLE ledger (version INTEGER)\`;

// An index, not a table.
export const LEDGER_INDEX_DDL = \`CREATE INDEX ledger_version ON ledger (version)\`;

export const notATable = 1;
const privateTable = pgTable("private", {});
`;

const [blobs, ledger, ...rest] = await withTypeScript((api) =>
  schemaComments(api, "blobs.ts", module),
);

describe("schemaComments", () => {
  test("finds exported tables and raw DDL constants only", () => {
    expect(blobs?.key).toBe("blobs");
    expect(ledger?.key).toBe("LEDGER_DDL");
    expect(rest).toEqual([]);
  });

  test("reads the declaration's doc comment without delimiters", () => {
    expect(blobs?.comment).toBe(
      "Committed blobs.\n\nColumns:\n- `storageKey`: Object key.",
    );
  });

  test("joins consecutive line comments and skips tool directives", () => {
    expect(blobs?.columns.get("sha256")).toBe(
      "Hex digest of the\nstored bytes.",
    );
    expect(blobs?.columns.get("byteLength")).toBe("Plaintext length.");
    expect(blobs?.columns.has("id")).toBe(false);
    expect(ledger?.comment).toBe("Ledger table.");
  });

  test("reads comments on indexes by their SQL name", () => {
    expect(blobs?.constraints.get("blobs_storage_key_idx")).toBe(
      "One row per key.",
    );
    expect(blobs?.constraints.has("blobs_sha_idx")).toBe(false);
  });

  test("reads comments on named check rules", () => {
    expect(blobs?.constraints.get("blobs_byte_length_range")).toBe(
      "No blob is empty.",
    );
    expect(blobs?.constraints.has("blobs_sha256_hex")).toBe(false);
  });
});

describe("tableDocs", () => {
  const columns = [
    { key: "failedAttempts", name: "failed_attempts" },
    { key: "lockedUntil", name: "locked_until" },
    { key: "trialExpiryAt", name: "trial_expiry_at" },
    { key: "trialExpiryAttempts", name: "trial_expiry_attempts" },
  ];

  test("moves column notes out of the description", () => {
    const docs = tableDocs(
      [
        "A user's authenticator.",
        "",
        "Columns:",
        "- `failedAttempts` / `lockedUntil`: Wrong codes and the",
        "  lockout they started.",
        "",
        "Indexes:",
        "- `(userId)` is the primary key.",
      ].join("\n"),
      columns,
    );
    expect(docs.description).toBe(
      "A user's authenticator.\n\nIndexes:\n- `(userId)` is the primary key.",
    );
    expect(docs.columns.get("failed_attempts")).toBe(
      "Wrong codes and the\nlockout they started.",
    );
    expect(docs.columns.get("locked_until")).toBe(
      docs.columns.get("failed_attempts"),
    );
    expect(docs.unknownNames).toEqual([]);
  });

  test("matches SQL names and prefix wildcards", () => {
    const docs = tableDocs(
      "Columns:\n- `locked_until`: Lockout.\n- `trialExpiry*`: Retry state.",
      columns,
    );
    expect(docs.columns.get("locked_until")).toBe("Lockout.");
    expect(docs.columns.get("trial_expiry_at")).toBe("Retry state.");
    expect(docs.columns.get("trial_expiry_attempts")).toBe("Retry state.");
    expect(docs.description).toBe("");
  });

  test("keeps and reports items that name no column", () => {
    const docs = tableDocs(
      "Summary.\n\nColumns:\n- `gone`: Stale.\n- `lockedUntil`: Lockout.",
      columns,
    );
    expect(docs.unknownNames).toEqual(["gone"]);
    expect(docs.description).toBe("Summary.\n\nColumns:\n- `gone`: Stale.");
    expect(docs.columns.get("locked_until")).toBe("Lockout.");
  });

  test("keeps a kept item's wrapped lines indented under it", () => {
    const docs = tableDocs(
      "Columns:\n- A note naming no column,\n  wrapped onto a second line.",
      columns,
    );
    expect(docs.description).toBe(
      "Columns:\n- A note naming no column,\n  wrapped onto a second line.",
    );
  });

  test("leaves a comment without a column list whole", () => {
    expect(tableDocs("Prose only.", columns)).toEqual({
      description: "Prose only.",
      columns: new Map(),
      unknownNames: [],
    });
  });
});

describe("enumDocs", () => {
  const columns = [
    { key: "operation", name: "operation" },
    { key: "provenance", name: "provenance" },
  ];

  test("extracts backticked enum value lists and strips the Enums section", () => {
    const docs = enumDocs(
      [
        "Table summary.",
        "",
        "Enums:",
        "- `operation`: `link`, `unlink`",
        "- `provenance`: `self`, `link`, `observed`",
      ].join("\n"),
      columns,
    );
    expect(docs.description).toBe("Table summary.");
    expect(docs.enums.get("operation")).toEqual(["link", "unlink"]);
    expect(docs.enums.get("provenance")).toEqual(["self", "link", "observed"]);
    expect(docs.unknownNames).toEqual([]);
    expect(docs.invalidItems).toEqual([]);
  });

  test("reports unknown columns, malformed lists, and duplicate enum values", () => {
    const docs = enumDocs(
      [
        "Summary.",
        "",
        "Enums:",
        "- `missing`: `a`, `b`",
        "- `operation`: plain, text",
        "- `provenance`: `self`, `self`",
      ].join("\n"),
      columns,
    );
    expect(docs.unknownNames).toEqual(["missing"]);
    expect(docs.invalidItems).toEqual(["`operation`", "`provenance`"]);
    expect(docs.enums.size).toBe(0);
  });
});
