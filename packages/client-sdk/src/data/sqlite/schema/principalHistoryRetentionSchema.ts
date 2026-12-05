import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema } from "../sqlTableSchema";

/** Encrypted key candidates survive disposable progress reclamation. */
export const principalKeyEnvelopeArchive = sqliteTable(
  "principal_key_envelope_archive",
  {
    /** Organization of the principal history the envelopes came from. */
    organizationId: text("organization_id").notNull(),
    /** Managed principal kind: `group` or `organization`. */
    principalType: text("principal_type").notNull(),
    /** Managed principal id. */
    principalId: text("principal_id").notNull(),
    /**
     * Hex SHA-256 fingerprint of the principal key the envelopes wrap;
     * candidate lookups match on it.
     */
    keyFingerprint: text("key_fingerprint").notNull(),
    /**
     * Policy version of the head that supplied the envelopes. A candidate
     * from an older version never replaces a newer one.
     */
    version: integer("version").notNull(),
    /**
     * JSON of that head's `currentMemberEnvelopes`: `principalType`,
     * `principalId`, `epoch`, `stateHash`, and `envelopes`, the principal
     * secret key wrapped to each member key. Read as a candidate when
     * unwrapping the principal key with this fingerprint.
     */
    envelopesJson: text("envelopes_json").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.organizationId,
        table.principalType,
        table.principalId,
        table.keyFingerprint,
      ],
    }),
    index("principal_key_envelope_archive_fingerprint_idx").on(
      table.keyFingerprint,
      table.version,
    ),
  ],
);

export const principalHistoryRetentionTables = [
  defineSqlTableSchema(principalKeyEnvelopeArchive),
];
