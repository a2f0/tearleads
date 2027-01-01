import { sql } from "drizzle-orm";
import {
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { checks, hasMinLength, isSha256Hex } from "./checkRules";
import { users } from "./users";

/**
 * Root-signed identity proof-of-possession statements (`root_identity_pop`),
 * stored 1:1 with `users` (`#3771` Gate 2).
 *
 * Every account's root ML-DSA-87 signing key signs this statement at
 * registration, binding `userId`, `identityTrustDomain`,
 * `rootSigningKeyFingerprint`, `rootRecoveryKeyFingerprint`, and the
 * identity-link v1 `identityBundleFingerprint`. Served on
 * `GET /auth/user-identity/:userId` and committed into `transparency_log_entries`
 * as an immutable `root_identity_pop` leaf so transparency logs prove key
 * possession rather than recording raw unsigned keys.
 *
 * Columns:
 * - `userId`: Owning user id (`users.id`). Primary key; immutable once stored.
 * - `version`: Wire format version (`1`).
 * - `suite`: Signing suite (`ml-dsa87-root-identity-pop-v1`).
 * - `identityTrustDomain`: Canonical deployment identity trust domain bound
 *   into `identityBundleFingerprint`.
 * - `rootSigningKeyFingerprint`: 64-character lowercase hex SHA-256 fingerprint
 *   of the user's root ML-DSA-87 signing public key.
 * - `rootRecoveryKeyFingerprint`: 64-character lowercase hex SHA-256
 *   fingerprint of the user's root ML-KEM-1024 recovery/encapsulation key.
 * - `identityBundleFingerprint`: 64-character lowercase hex identity-link v1
 *   bundle commitment.
 * - `signedAt`: Canonical UTC ISO-8601 signing timestamp
 *   (`YYYY-MM-DDTHH:MM:SS.sssZ`).
 * - `signature`: Base64 ML-DSA-87 signature verbatim as signed.
 * - `statementHash`: 64-character lowercase hex domain-separated SHA-256 hash
 *   of the canonical `root_identity_pop` payload (`tearleads.keying.root-identity-pop`),
 *   matching the `statementHash` committed in the `root_identity_pop`
 *   transparency leaf.
 * - `createdAt`: Server-side insertion timestamp; not part of the signed
 *   statement.
 *
 * Indexes:
 * - `user_root_identity_pops_statement_hash_idx` enforces global uniqueness of
 *   `statementHash` and supports reverse lookups from transparency leaves.
 */
export const userRootIdentityPops = pgTable(
  "user_root_identity_pops",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    suite: text("suite").notNull(),
    identityTrustDomain: text("identity_trust_domain").notNull(),
    rootSigningKeyFingerprint: text("root_signing_key_fingerprint").notNull(),
    rootRecoveryKeyFingerprint: text("root_recovery_key_fingerprint").notNull(),
    identityBundleFingerprint: text("identity_bundle_fingerprint").notNull(),
    signedAt: text("signed_at").notNull(),
    signature: text("signature").notNull(),
    statementHash: text("statement_hash").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("user_root_identity_pops_statement_hash_idx").on(
      table.statementHash,
    ),
    ...checks({
      user_root_identity_pops_version_check: sql`${table.version} = 1`,
      user_root_identity_pops_suite_check: sql`${table.suite} = 'ml-dsa87-root-identity-pop-v1'`,
      user_root_identity_pops_trust_domain_check: hasMinLength(
        table.identityTrustDomain,
        1,
      ),
      user_root_identity_pops_signing_fp_hex: isSha256Hex(
        table.rootSigningKeyFingerprint,
      ),
      user_root_identity_pops_recovery_fp_hex: isSha256Hex(
        table.rootRecoveryKeyFingerprint,
      ),
      user_root_identity_pops_bundle_fp_hex: isSha256Hex(
        table.identityBundleFingerprint,
      ),
      user_root_identity_pops_signed_at_format: sql`${table.signedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$'`,
      user_root_identity_pops_signature_non_empty: hasMinLength(
        table.signature,
        1,
      ),
      user_root_identity_pops_statement_hash_hex: isSha256Hex(
        table.statementHash,
      ),
    }),
  ],
);
