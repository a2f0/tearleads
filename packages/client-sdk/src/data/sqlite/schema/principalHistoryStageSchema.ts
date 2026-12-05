import { desc } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { principalCurrentFingerprintJson } from "../principalKeyFingerprintJson";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";
import { principalHistoryRetentionTables } from "./principalHistoryRetentionSchema";

/**
 * Provisional, locally authenticated verification work; never an app
 * checkpoint. `scopeId`, `touchedAt`, and `rootHash` are retention hints,
 * never authenticated recovery state.
 */
export const principalHistoryStages = sqliteTable(
  "principal_history_stages",
  {
    /**
     * Hex SHA-256 of the organization, the expected head (principal, version,
     * key epoch, state hash, key fingerprint), and the history context. One
     * stage per head being verified.
     */
    id: text("id").primaryKey(),
    /** Organization the principal history belongs to. */
    organizationId: text("organization_id").notNull(),
    /**
     * Evidence scope of the principal history the stage belongs to, as in
     * `principal_history_prefixes`; an eviction hint.
     */
    scopeId: text("scope_id").notNull(),
    /**
     * Format of the principal identity data in this row. Always `1`;
     * restoring a backup row with any other value is refused.
     */
    identityBundleFormat: integer("identity_bundle_format")
      .notNull()
      .default(1),
    /**
     * JSON of the head's current artifacts: `currentState`, `currentPayload`,
     * `currentProjection`, `currentGrants`, and `currentMemberEnvelopes`. A
     * public history stores the canonical JSON of the newest cited authority
     * group head, or `null`.
     */
    currentJson: text("current_json").notNull(),
    /**
     * Policy version verified through; the next history page is requested
     * after it. A complete stage holds the head's version minus one.
     */
    afterVersion: integer("after_version").notNull(),
    /** Whether the history is verified through the head. */
    complete: integer("complete", { mode: "boolean" }).notNull(),
    /**
     * Epoch milliseconds when a writer last saved or used the stage; an
     * eviction hint.
     */
    touchedAt: integer("touched_at").notNull(),
    /**
     * Sealed verifier progress, `v3.<iv>.<ciphertext>` with base64 parts:
     * AES-GCM under a key derived from the local key, bound to the row's id,
     * organization, head, `afterVersion`, `complete`, and `currentJson`. A
     * save fails when another writer replaced it after the load.
     */
    progress: text("progress").notNull(),
    /**
     * Hex root hash of the history index the stage has verified; the stage
     * keeps that `principal_history_nodes` row live. A disposable liveness
     * hint; null holds no reference.
     */
    rootHash: text("root_hash"),
  },
  (table) => [
    index("principal_history_stages_key_fingerprint_idx").on(
      principalCurrentFingerprintJson(table.currentJson),
      table.complete,
      desc(table.afterVersion),
    ),
    index("principal_history_stages_organization_idx").on(table.organizationId),
    index("principal_history_stages_scope_idx").on(
      table.scopeId,
      table.organizationId,
      table.complete,
      desc(table.afterVersion),
      desc(table.touchedAt),
      table.id,
    ),
    index("principal_history_stages_incomplete_idx").on(
      table.scopeId,
      table.organizationId,
      table.complete,
      desc(table.touchedAt),
      table.id,
    ),
  ],
);

export const principalHistoryStageTables: ReadonlyArray<SqlTableSchema> = [
  {
    ...defineSqlTableSchema(principalHistoryStages),
    requiredColumns: [
      "scope_id",
      "touched_at",
      "root_hash",
      "identity_bundle_format",
    ],
  },
  ...principalHistoryRetentionTables,
];
