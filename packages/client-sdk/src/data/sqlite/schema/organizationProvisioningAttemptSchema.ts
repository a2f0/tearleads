import {
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

/**
 * Durable client-side provisioning handoff, keyed by the replacement source,
 * native-restore scope, or (for ordinary creates) the generated organization
 * id.
 *
 * The replacement request is intentionally retained until both remote
 * provisioning and the organization-scoped local reset commit. A lost HTTP
 * response or a failed local reset can therefore replay the exact signed
 * artifacts instead of minting an incompatible second organization. Ordinary
 * creates retain a user-and-input-scoped intent only until the local bootstrap
 * commits, allowing a subsequent deliberate create with identical inputs.
 * Greenfield storage: prechange attempts are not migrated.
 */
export const organizationProvisioningAttempts = sqliteTable(
  "organization_provisioning_attempts",
  {
    /**
     * Attempt key: the id of the organization being replaced,
     * `native-subscription-restore:<userId>` for a native subscription
     * restore, or the new organization's own id for an ordinary create.
     */
    replacedOrganizationId: text("replaced_organization_id").primaryKey(),
    /** User who started the attempt; another user's attempt is refused. */
    userId: text("user_id").notNull(),
    /** Id of the organization the attempt provisions. */
    organizationId: text("organization_id").notNull(),
    /** Id of the new organization's root container. */
    rootContainerId: text("root_container_id").notNull(),
    /**
     * Principal identity format of the stored artifacts. Rows keep the
     * default `1`; a backup restore refuses any other value as obsolete.
     */
    identityBundleFormat: integer("identity_bundle_format")
      .notNull()
      .default(1),
    /**
     * JSON of the provisioning artifacts: the signed initial groups,
     * organization policy, and root container, the replacement
     * authorization or null, and the container and document bootstraps
     * with their keys. Byte fields are encoded as
     * `{ "__tearleadsProvisioningBytes": "<base64>" }`.
     */
    serializedArtifacts: text("serialized_artifacts").notNull(),
    /**
     * Canonical JSON of an ordinary create's inputs: the user id, base64
     * signing and encapsulation public keys, organization profile name,
     * roster nickname, and provisioned system containers. Unique per user,
     * so a retried identical create reuses this attempt. Null for
     * replacements and native subscription restores.
     */
    creationIntent: text("creation_intent"),
    /** ISO-8601 time the attempt was first stored. */
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("organization_provisioning_creation_intent_idx").on(
      table.userId,
      table.creationIntent,
    ),
  ],
);

export const organizationProvisioningAttemptTables: ReadonlyArray<SqlTableSchema> =
  [
    {
      ...defineSqlTableSchema(organizationProvisioningAttempts),
      requiredColumns: ["creation_intent", "identity_bundle_format"],
    },
  ];

export const organizationProvisioningAttemptSQLiteSchema = {
  organizationProvisioningAttempts,
};
