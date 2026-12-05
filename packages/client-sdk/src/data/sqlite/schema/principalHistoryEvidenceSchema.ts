import { desc, type SQLWrapper, sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { principalCurrentFingerprintJson } from "../principalKeyFingerprintJson";
import { defineSqlTableSchema } from "../sqlTableSchema";

/**
 * A completed, locally authenticated prefix; never an application trust pin.
 */
export const principalHistoryPrefixes = sqliteTable(
  "principal_history_prefixes",
  {
    /**
     * Evidence scope: hex SHA-256 of the organization, the principal's type
     * and id, and the history context. One prefix per scope.
     */
    scopeId: text("scope_id").primaryKey(),
    /** Organization the principal history belongs to. */
    organizationId: text("organization_id").notNull(),
    /** Policy version of the verified head the prefix reaches. */
    version: integer("version").notNull(),
    /**
     * Format of the principal identity data in this row. Always `1`;
     * restoring a backup row with any other value is refused.
     */
    identityBundleFormat: integer("identity_bundle_format")
      .notNull()
      .default(1),
    /**
     * Canonical JSON of the verified head: `principalType`, `principalId`,
     * `version`, `keyEpoch`, `stateHash`, and `keyFingerprint`.
     */
    headJson: text("head_json").notNull(),
    /**
     * JSON of the head's current artifacts: `currentState`, `currentPayload`,
     * `currentProjection`, `currentGrants`, and `currentMemberEnvelopes`. A
     * public history, which carries no private artifacts, stores the
     * canonical JSON of the newest cited authority group head, or `null`.
     */
    currentJson: text("current_json").notNull(),
    /**
     * Sealed verifier progress, `v3.<iv>.<ciphertext>` with base64 parts:
     * AES-GCM under a key derived from the local key, bound to the row's
     * scope, organization, version, `headJson`, and `currentJson`. Writers
     * compare it to detect a concurrent replacement.
     */
    progress: text("progress").notNull(),
    /**
     * Hex root hash of the history index the prefix proves; the prefix keeps
     * that `principal_history_nodes` row live. A disposable liveness hint;
     * null holds no reference.
     */
    rootHash: text("root_hash"),
  },
  (table) => [
    index("principal_history_prefixes_key_fingerprint_idx").on(
      principalCurrentFingerprintJson(table.currentJson),
      desc(table.version),
    ),
    index("principal_history_prefixes_organization_idx").on(
      table.organizationId,
    ),
  ],
);

/** Match the held-state query to its expression index, including corrupt rows. */
export function principalHistoryEntryStateHashJson(column: SQLWrapper) {
  return sql<string>`json_extract(CASE WHEN json_valid(${column}) THEN ${column} END, '$.state.stateHash')`;
}

/**
 * Entries are selected by their exact signed leaf, including signature bytes,
 * or by state hash to supply a held head state to public history reads.
 */
export const principalHistoryEntries = sqliteTable(
  "principal_history_entries",
  {
    /**
     * Evidence scope the entry belongs to, as in
     * `principal_history_prefixes`.
     */
    scopeId: text("scope_id").notNull(),
    /** Organization of the evidence scope. */
    organizationId: text("organization_id").notNull(),
    /**
     * Hex SHA-256 history-index leaf of the entry's signed state, covering
     * its principal, version, key epoch and fingerprint, state hash, and
     * signature.
     */
    leafHash: text("leaf_hash").notNull(),
    /**
     * Format of the principal identity data in this row. Always `1`;
     * restoring a backup row with any other value is refused.
     */
    identityBundleFormat: integer("identity_bundle_format")
      .notNull()
      .default(1),
    /**
     * JSON of the signed state chain entry as served: `state`, `projection`,
     * and `grants`. The state-hash index reads `$.state.stateHash`.
     */
    entryJson: text("entry_json").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scopeId, table.leafHash] }),
    index("principal_history_entries_organization_idx").on(
      table.organizationId,
    ),
    index("principal_history_entries_state_hash_idx").on(
      principalHistoryEntryStateHashJson(table.entryJson),
    ),
  ],
);

/**
 * One row per hash a scope's graph mentions. Child hashes are set once the
 * node itself is stored: that untrusted proof material is checked against a
 * locally restored private root. A row without them is a liveness placeholder
 * for a referenced hash, such as a leaf or a root not stored yet. The count and
 * `managed` flag are disposable liveness hints for reclamation.
 */
export const principalHistoryNodes = sqliteTable(
  "principal_history_nodes",
  {
    /**
     * Evidence scope the node belongs to, as in `principal_history_prefixes`.
     */
    scopeId: text("scope_id").notNull(),
    /**
     * Organization of the evidence scope. Reference decrements and
     * reclamation change only rows in the scope's organization.
     */
    organizationId: text("organization_id").notNull(),
    /**
     * Hex SHA-256 hash the row tracks: a stored index node, or a leaf or root
     * referenced before it is stored.
     */
    hash: text("hash").notNull(),
    /**
     * Live incoming edges: stored parent nodes, plus prefix and stage rows
     * whose `rootHash` names this hash. Decrements stop at zero.
     */
    referenceCount: integer("reference_count").notNull(),
    /**
     * Set when this client stores the node's children. Reclamation deletes
     * only managed rows whose count is zero; placeholders start unmanaged.
     */
    managed: integer("managed", { mode: "boolean" }).notNull(),
    /** Left child hash of a stored node; null for a placeholder. */
    leftHash: text("left_hash"),
    /** Right child hash of a stored node; null for a placeholder. */
    rightHash: text("right_hash"),
  },
  (table) => [
    primaryKey({ columns: [table.scopeId, table.hash] }),
    index("principal_history_nodes_reclaim_idx").on(
      table.scopeId,
      table.organizationId,
      table.managed,
      table.referenceCount,
      table.hash,
    ),
    index("principal_history_nodes_organization_idx").on(table.organizationId),
  ],
);

export const principalHistoryEvidenceTables = [
  {
    ...defineSqlTableSchema(principalHistoryPrefixes),
    requiredColumns: ["current_json", "root_hash", "identity_bundle_format"],
  },
  {
    ...defineSqlTableSchema(principalHistoryEntries),
    requiredColumns: ["identity_bundle_format"],
  },
  {
    ...defineSqlTableSchema(principalHistoryNodes),
    requiredColumns: ["reference_count"],
  },
];
