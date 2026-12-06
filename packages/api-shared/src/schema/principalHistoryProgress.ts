import type { ManagedRecipientPrincipalType } from "@tearleads/crypto";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export type PrincipalHistoryVerificationKind = "policy" | "authority";

/**
 * Locally authenticated verification hints, never principal authority by
 * themselves. Only the server's private progress key can validate the sealed
 * prefix; the plain columns merely locate candidates. Losing these rows costs
 * bounded re-verification and must not require a principal repair write.
 */
export const principalHistoryProgress = pgTable(
  "principal_history_progress",
  {
    /** Surrogate database primary key. */
    id: uuid("id").defaultRandom().primaryKey(),
    /** Managed principal kind: `organization` or `group`. */
    principalType: text("principal_type")
      .$type<ManagedRecipientPrincipalType>()
      .notNull(),
    /** Principal whose signed state history was verified. */
    principalId: uuid("principal_id").notNull(),
    /**
     * `policy` when the principal's own policy chain was verified, or
     * `authority` when a group's history was verified as the external admin
     * authority for another principal's states.
     */
    verificationKind: text("verification_kind")
      .$type<PrincipalHistoryVerificationKind>()
      .notNull(),
    /**
     * Hex SHA-256 naming the server key, rule revisions, and verification
     * kind that sealed `progress`. Lookups use the current value, so rows
     * sealed under another key, process-ephemeral key, or revision are never
     * read.
     */
    protectionId: text("protection_id").notNull(),
    /**
     * Hex SHA-256 of the principal and the earlier heads the verification was
     * asked to retain. Progress is reused only for the same input.
     */
    inputHash: text("input_hash").notNull(),
    /**
     * Principal state version the saved progress verified through. A lookup
     * takes the highest version at or below the head it verifies.
     */
    version: bigint("version", { mode: "number" }).notNull(),
    /** State hash of the verified head at `version`. */
    stateHash: text("state_hash").notNull(),
    /** Key epoch of the verified head at `version`. */
    keyEpoch: bigint("key_epoch", { mode: "number" }).notNull(),
    /** Key fingerprint of the verified head at `version`. */
    keyFingerprint: text("key_fingerprint").notNull(),
    /**
     * Sealed verifier snapshot, `v3.<iv>.<ciphertext>` with base64 parts:
     * AES-GCM under a key derived via HKDF-SHA256 from
     * `DOCUMENT_SYNC_CURSOR_HMAC_KEY` (required in production), or a random
     * 32-byte per-process key when no server secret is configured outside
     * production. A restored snapshot must match this row's head columns
     * before it is used.
     */
    progress: text("progress").notNull(),
    /** Server-side timestamp of the latest write of this row. */
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    check(
      "principal_history_progress_key_epoch_range",
      sql`${table.keyEpoch} >= 1 AND ${table.keyEpoch} <= 9007199254740991 AND ${table.keyEpoch} = CAST(${table.keyEpoch} AS BIGINT)`,
    ),
    check(
      "principal_history_progress_version_range",
      sql`${table.version} >= 1 AND ${table.version} <= 9007199254740991`,
    ),
    check(
      "principal_history_progress_kind",
      sql`${table.verificationKind} IN ('policy', 'authority')`,
    ),
    uniqueIndex("principal_history_progress_version_idx").on(
      table.principalType,
      table.principalId,
      table.verificationKind,
      table.inputHash,
      table.protectionId,
      table.version,
    ),
  ],
);
