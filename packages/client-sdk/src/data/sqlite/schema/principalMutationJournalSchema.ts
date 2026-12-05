import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema } from "../sqlTableSchema";

/**
 * Authored work survives cache resets and remains until its outcome is known.
 */
export const principalMutationJournal = sqliteTable(
  "principal_mutation_journal",
  {
    /**
     * Base64 SHA-256 of the domain-tagged journal scope: identity trust
     * domain, organization, user, signing key fingerprint, and the device
     * signer when present. At most one unresolved mutation per scope.
     */
    scopeId: text("scope_id").primaryKey(),
    /** Organization the mutation targets; must match the opening scope. */
    organizationId: text("organization_id").notNull(),
    /**
     * Format of the principal identity data in this row. Always `1`;
     * restoring a backup row with any other value is refused.
     */
    identityBundleFormat: integer("identity_bundle_format")
      .notNull()
      .default(1),
    /** Canonical JSON of the authored mutation: its complete wire body. */
    serializedRequest: text("serialized_request").notNull(),
    /**
     * Base64 ML-DSA-87 signature by the user's identity signing key over the
     * scope and `serializedRequest`, checked before the request is parsed.
     */
    signature: text("signature").notNull(),
  },
);

export const principalMutationJournalTables = [
  {
    ...defineSqlTableSchema(principalMutationJournal),
    requiredColumns: ["identity_bundle_format"],
  },
];
