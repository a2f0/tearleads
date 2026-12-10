import { desc, sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import { principalStateFingerprintJson } from "../principalKeyFingerprintJson";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";
import { principalHistoryEvidenceTables } from "./principalHistoryEvidenceSchema";
import { principalHistoryStageTables } from "./principalHistoryStageSchema";

/**
 * Every verified policy bundle kept per managed principal: the one current
 * head, and older bundles retained for exact-reference verification and epoch
 * key unwrapping. Promotion flips `isCurrent` instead of copying bundles.
 */
export const principalPolicyBundles = sqliteTable(
  "principal_policy_bundles",
  {
    /** Managed principal kind: `group` or `organization`. */
    principalType: text("principal_type").notNull(),
    /** Managed principal id. */
    principalId: text("principal_id").notNull(),
    /** Hex SHA-256 state hash of the bundle's head state. */
    stateHash: text("state_hash").notNull(),
    /**
     * Whether the bundle is the principal's current head; at most one row
     * per principal is current, and older bundles stay as retained rows.
     */
    isCurrent: integer("is_current", { mode: "boolean" }).notNull(),
    /**
     * Format of the principal identity data in this row. Always `1`;
     * restoring a backup row with any other value is refused.
     */
    identityBundleFormat: integer("identity_bundle_format")
      .notNull()
      .default(1),
    /**
     * JSON of the head's signed policy state, including `version`,
     * `keyEpoch`, `keyFingerprint`, `stateHash`, and `signature`. The
     * key-fingerprint index reads `$.keyFingerprint`.
     */
    currentStateJson: text("current_state_json").notNull(),
    /**
     * JSON of the head's encrypted payload, `{ ciphertext }`, which readers
     * check against the state's signed `payloadCiphertextHash`.
     */
    currentPayloadJson: text("current_payload_json").notNull(),
    /**
     * JSON array of the head's members: `userId`, `role` (`member` or
     * `admin`), and `identityBundleFingerprint`.
     */
    currentProjectionJson: text("current_projection_json").notNull(),
    /**
     * JSON array of the head's container grants: `containerId` and
     * `accessLevel` (`read`, `write`, or `admin`).
     */
    currentGrantsJson: text("current_grants_json").notNull(),
    /**
     * JSON of the head's member envelopes: the principal secret key wrapped
     * to each member key for the head's key epoch.
     */
    currentMemberEnvelopesJson: text("current_member_envelopes_json").notNull(),
    /**
     * JSON array of earlier state chain entries stored with the bundle, each
     * with `state`, `projection`, and `grants`; may be empty.
     */
    previousStatesJson: text("previous_states_json").notNull(),
    /**
     * ISO-8601 time the bundle was stored or last made current. Key
     * candidate lookups take the newest by it.
     */
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.principalType, table.principalId, table.stateHash],
    }),
    uniqueIndex("principal_policy_bundles_current_idx")
      .on(table.principalType, table.principalId)
      .where(sql`${table.isCurrent} = 1`),
    index("principal_policy_bundles_key_fingerprint_idx").on(
      principalStateFingerprintJson(table.currentStateJson),
      table.isCurrent,
      desc(table.updatedAt),
    ),
  ],
);

/**
 * Exact policy states mapped to every retained bundle chain that contains
 * them.
 */
export const principalPolicyBundleReferences = sqliteTable(
  "principal_policy_bundle_references",
  {
    /** Managed principal kind: `group` or `organization`. */
    principalType: text("principal_type").notNull(),
    /** Managed principal id. */
    principalId: text("principal_id").notNull(),
    /** Policy version of the referenced state. */
    version: integer("version").notNull(),
    /** Hex SHA-256 state hash of the referenced state. */
    stateHash: text("state_hash").notNull(),
    /** Principal key epoch of the referenced state. */
    keyEpoch: integer("key_epoch").notNull(),
    /** Hex SHA-256 fingerprint of the principal key at that state. */
    keyFingerprint: text("key_fingerprint").notNull(),
    /** Version of the head of the retained bundle that contains the state. */
    bundleVersion: integer("bundle_version").notNull(),
    /**
     * State hash of that bundle head. A state indexed under two different
     * heads at one bundle version is rejected as equivocation.
     */
    bundleStateHash: text("bundle_state_hash").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.principalType,
        table.principalId,
        table.version,
        table.stateHash,
        table.keyEpoch,
        table.keyFingerprint,
        table.bundleStateHash,
      ],
    }),
  ],
);

/**
 * Durable organization ownership for every managed-principal cache, and its
 * monotonic anti-rollback pin. Policy caching records the owner before any
 * pin, so a row with a null version, state hash, and update time is owned but
 * not pinned; the pin readers treat it as no checkpoint.
 */
export const principalPolicyCheckpoints = sqliteTable(
  "principal_policy_checkpoints",
  {
    /** Managed principal kind: `group` or `organization`. */
    principalType: text("principal_type").notNull(),
    /** Managed principal id. */
    principalId: text("principal_id").notNull(),
    /**
     * Organization that owns the principal's cache; an organization principal
     * owns itself. Writes from another organization are refused.
     */
    organizationId: text("organization_id").notNull(),
    /** Pinned head version. It only advances; null when not pinned. */
    version: integer("version"),
    /**
     * Hex SHA-256 state hash pinned at `version`; a different hash at the
     * same version is refused. Null when not pinned.
     */
    stateHash: text("state_hash"),
    /**
     * ISO-8601 time the pin was last written; null when not pinned. A
     * checkpoint advance that finds the pin unchanged does not write it.
     */
    updatedAt: text("updated_at"),
  },
  (table) => [
    primaryKey({ columns: [table.principalType, table.principalId] }),
  ],
);

export const principalPolicyCheckpointTable = {
  ...defineSqlTableSchema(principalPolicyCheckpoints),
  requiredColumns: ["organization_id"],
};

export const principalPolicyTables: ReadonlyArray<SqlTableSchema> = [
  {
    ...defineSqlTableSchema(principalPolicyBundles),
    requiredColumns: ["identity_bundle_format"],
  },
  defineSqlTableSchema(principalPolicyBundleReferences),
  principalPolicyCheckpointTable,
  ...principalHistoryStageTables,
  ...principalHistoryEvidenceTables,
];
