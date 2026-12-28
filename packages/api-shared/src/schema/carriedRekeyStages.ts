import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export type CarriedRekeyStageTargetKind =
  "container_rotation" | "principal_policy";

export interface CarriedRekeyStagePolicyRef {
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly stateHash: string;
  readonly version: number;
}

export interface CarriedRekeyStageDeviceHeadRef {
  readonly stateHash: string;
  readonly userId: string;
  readonly version: number;
}

/**
 * Uncommitted carried descendant container rekey stages awaiting atomic
 * promotion by a container rotation (`revoke`, `rekey`, `move`) or a principal
 * policy rematerialization (`#3602`).
 *
 * Staging lets large organizations upload carried descendant rekeys in bounded
 * chunks (`MAX_STAGED_CARRIED_REKEYS_CHUNK = 64`, up to
 * `MAX_STAGED_CARRIED_REKEYS = 1024`) without exceeding the 32 MiB request body
 * limit or single-request Worker memory ceilings. Nothing becomes visible to
 * committed container or keying state until the committing rotation transaction
 * locks the stage row, verifies ownership, target binding, expiry, completeness,
 * and freshness, promotes every entry atomically in parent-first order, and
 * deletes the stage row.
 *
 * Columns:
 * - `id`: Stable stage id returned to the client.
 * - `organizationId`: Organization namespace checked at upload and promotion.
 * - `ownerUserId`: Authenticated user who created the stage and is allowed to
 *   inspect, upload chunks to, abandon, or promote it.
 * - `targetKind`: Committing mutation kind (`container_rotation` or
 *   `principal_policy`).
 * - `targetContainerId`: Primary container being rotated when
 *   `targetKind = 'container_rotation'`; `null` otherwise.
 * - `targetPrincipalId`: Principal being rematerialized when
 *   `targetKind = 'principal_policy'`; `null` otherwise.
 * - `expectedContainerIds`: Ordered parent-first list of carried descendant
 *   container ids the stage commits (`1..=1024`, matching
 *   `MAX_STAGED_CARRIED_REKEYS`).
 * - `expiresAt`: Expiration timestamp after which upload and promotion refuse
 *   the stage and the expiry sweep deletes it.
 * - `createdAt`: Server-side stage creation timestamp.
 * - `updatedAt`: Server-side timestamp bumped when chunks are uploaded or
 *   re-signed.
 *
 * Indexes:
 * - `(expiresAt, id)` backs the expiry sweep.
 * - `(organizationId, expiresAt, id)` backs per-organization active stage
 *   counting and future organization purge cleanup (wired with the first writer).
 * - `(ownerUserId, expiresAt, id)` backs owner stage lookups and future account
 *   deletion cleanup (wired with the first writer).
 */
export const carriedRekeyStages = pgTable(
  "carried_rekey_stages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    targetKind: text("target_kind")
      .$type<CarriedRekeyStageTargetKind>()
      .notNull(),
    targetContainerId: uuid("target_container_id"),
    targetPrincipalId: uuid("target_principal_id"),
    expectedContainerIds: jsonb("expected_container_ids")
      .$type<string[]>()
      .notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("carried_rekey_stages_expires_at_idx").on(table.expiresAt, table.id),
    index("carried_rekey_stages_org_expires_at_idx").on(
      table.organizationId,
      table.expiresAt,
      table.id,
    ),
    index("carried_rekey_stages_owner_expires_at_idx").on(
      table.ownerUserId,
      table.expiresAt,
      table.id,
    ),
    check(
      "carried_rekey_stages_target_kind_check",
      sql`(${table.targetKind} = 'container_rotation' AND ${table.targetContainerId} IS NOT NULL AND ${table.targetPrincipalId} IS NULL) OR (${table.targetKind} = 'principal_policy' AND ${table.targetPrincipalId} IS NOT NULL AND ${table.targetContainerId} IS NULL)`,
    ),
    check(
      "carried_rekey_stages_expected_ids_check",
      sql`jsonb_typeof(${table.expectedContainerIds}) = 'array' AND jsonb_array_length(${table.expectedContainerIds}) >= 1 AND jsonb_array_length(${table.expectedContainerIds}) <= 1024`,
    ),
  ],
);

/**
 * Individual signed carried descendant `container.rekey` requests staged under
 * a parent row in `carried_rekey_stages` (`#3602`).
 *
 * Deleting the parent stage row on promotion, explicit abandon, or expiry sweep
 * cascades to remove all staged entries atomically.
 *
 * Columns:
 * - `stageId`: Parent stage id (`ON DELETE CASCADE`).
 * - `containerId`: Descendant container id this staged rekey updates.
 * - `seqIndex`: Zero-based parent-first application index matching the
 *   container's position in `carried_rekey_stages.expected_container_ids`.
 * - `expectedPreviousManifestHash`: Cited previous container manifest head hash
 *   at the time this entry was signed, used to detect direct staleness before
 *   commit.
 * - `expectedManifestHash`: Speculative new manifest hash produced by this
 *   staged entry, cited by any staged child entries below it.
 * - `expectedKeyEpochId`: Speculative new `containerKeyEpochId` minted by this
 *   staged entry, cited by staged child entries' `parentKekRef`.
 * - `expectedParentContainerId`: Immediate parent container id in the
 *   speculative chain.
 * - `expectedParentManifestHash`: Parent manifest hash cited by this entry in
 *   `previousContainerPathRefs` (either a committed ancestor head or an earlier
 *   staged ancestor's `expectedManifestHash`).
 * - `expectedParentKeyEpochId`: Parent `containerKeyEpochId` cited by this
 *   entry's `parentKekRef`, enabling cascading staleness detection when a
 *   staged parent is re-signed.
 * - `referencedPolicyRefs`: Cited principal policy heads
 *   (`[{ principalType, principalId, version, stateHash }]`) checked for
 *   staleness using the `(principalType, principalId, stateHash)` index order.
 * - `referencedDeviceHeads`: Cited user device-state heads
 *   (`[{ userId, version, stateHash }]`) checked for staleness.
 * - `mutationRequest`: Complete signed `ContainerMutationRequest` payload
 *   promoted inside the committing rotation transaction.
 * - `createdAt`: Server-side initial upload timestamp.
 * - `updatedAt`: Server-side timestamp bumped when a stale entry is re-signed.
 *
 * Indexes:
 * - `(stageId, seqIndex)` enforces deterministic parent-first streaming
 *   promotion order.
 */
export const carriedRekeyStageEntries = pgTable(
  "carried_rekey_stage_entries",
  {
    stageId: uuid("stage_id")
      .notNull()
      .references(() => carriedRekeyStages.id, { onDelete: "cascade" }),
    containerId: uuid("container_id").notNull(),
    seqIndex: integer("seq_index").notNull(),
    expectedPreviousManifestHash: text(
      "expected_previous_manifest_hash",
    ).notNull(),
    expectedManifestHash: text("expected_manifest_hash").notNull(),
    expectedKeyEpochId: text("expected_key_epoch_id").notNull(),
    expectedParentContainerId: uuid("expected_parent_container_id").notNull(),
    expectedParentManifestHash: text("expected_parent_manifest_hash").notNull(),
    expectedParentKeyEpochId: text("expected_parent_key_epoch_id").notNull(),
    referencedPolicyRefs: jsonb("referenced_policy_refs")
      .$type<CarriedRekeyStagePolicyRef[]>()
      .notNull(),
    referencedDeviceHeads: jsonb("referenced_device_heads")
      .$type<CarriedRekeyStageDeviceHeadRef[]>()
      .notNull(),
    mutationRequest: jsonb("mutation_request")
      .$type<Record<string, unknown>>()
      .notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.stageId, table.containerId],
      name: "carried_rekey_stage_entries_pk",
    }),
    uniqueIndex("carried_rekey_stage_entries_stage_seq_idx").on(
      table.stageId,
      table.seqIndex,
    ),
    check(
      "carried_rekey_stage_entries_seq_index_range",
      sql`${table.seqIndex} >= 0 AND ${table.seqIndex} < 1024`,
    ),
    check(
      "carried_rekey_stage_entries_policy_refs_check",
      sql`jsonb_typeof(${table.referencedPolicyRefs}) = 'array'`,
    ),
    check(
      "carried_rekey_stage_entries_device_heads_check",
      sql`jsonb_typeof(${table.referencedDeviceHeads}) = 'array'`,
    ),
    check(
      "carried_rekey_stage_entries_request_check",
      sql`jsonb_typeof(${table.mutationRequest}) = 'object'`,
    ),
  ],
);
