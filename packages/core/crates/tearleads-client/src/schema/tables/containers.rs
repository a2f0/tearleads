//! Canonical SQLite tables for containers, hydration tombstones, metadata revalidations, and container lifecycle holds.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Listing tombstones held back for lack of signed evidence.
///
/// A container listing names `(documentId, containerId)` pairs the server says
/// are no longer linked. The pair is only removed from
/// `documentContainerProjection` once the document's verified head link-set
/// manifest omits the container. While that evidence is unavailable (the head
/// cannot be fetched, or the requester no longer reads the document) the pair
/// is held here instead: the row stays, the placement is hidden from container
/// views, and the sync lane `held:placements` reads the head again, up to eight
/// times. A verified head that still links the container clears `hidden`, but
/// retains the retry because that head may lag the listing. A later head that
/// omits it applies the removal. All hidden placements remain available through
/// orphan recovery.
///
/// Indexes:
/// - `(documentId, containerId)` is the primary key: one hold per placement.
///
/// Columns:
/// - `document_id`: Server document id the tombstone names.
/// - `container_id`: Container the tombstone would unlink the document from.
/// - `tombstoned_at`: Server timestamp carried by the tombstone. Empty if there is
///   none, and a listing names the document in a container without a link.
/// - `attempts`: Verification attempts so far; the retry backoff grows with it.
/// - `hidden`: False when signed evidence still links this placement.
/// - `updated_at`: Local timestamp of the last hold or retry.
const CONTAINER_DOCUMENT_TOMBSTONE_HOLDS: TableDefinition = TableDefinition {
    name: "container_document_tombstone_holds",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "container_document_tombstone_holds" (
  "document_id" TEXT NOT NULL,
  "container_id" TEXT NOT NULL,
  "tombstoned_at" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "hidden" INTEGER NOT NULL DEFAULT 1,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("document_id", "container_id")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "container_document_tombstone_holds_container_idx" ON "container_document_tombstone_holds" ("container_id", "document_id")"#,
    ],
    required_columns: &["hidden"],
};

/// Latest removal observed for each container. Hydration must observe the same
/// generation before fetching verified restoration evidence; unsigned clocks
/// never establish a terminal deletion or bypass a concurrent removal. Cleared
/// observations retain their generation so remove/restore/remove cannot reuse it.
///
/// Columns:
/// - `container_id`: Removed container; one row per container.
/// - `generation`: Removal count for the container: 1 at first, raised by each removal.
/// - `cleared`: Whether a verified hydration that observed this removal has restored
///   the container. Only uncleared rows fence hydration; the next removal
///   resets it to false.
/// - `reason`: `deleted` or `access_revoked`. Once `deleted`, a later
///   `access_revoked` removal keeps `deleted`.
/// - `updated_at`: ISO-8601 time of the latest recorded removal; a new removal keeps the
///   later of the stored and new times.
const CONTAINER_HYDRATION_TOMBSTONES: TableDefinition = TableDefinition {
    name: "container_hydration_tombstones",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "container_hydration_tombstones" (
  "container_id" TEXT NOT NULL PRIMARY KEY,
  "generation" INTEGER NOT NULL DEFAULT 1,
  "cleared" INTEGER NOT NULL DEFAULT 0,
  "reason" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &["cleared"],
};

/// Container metadata documents a listing showed may have moved since this
/// client last read them, and that still owe a read. A hint lost before this
/// client subscribed, or while it was offline, is otherwise never recovered for
/// a clean metadata document. Written before the listing's timestamps and lane
/// watermark advance, so a restart before the read still owes it.
///
/// Columns:
/// - `document_id`: Server id of the container metadata document owed a read.
/// - `advertised_update_count`: The metadata update count the listing advertised; a read settles the
///   request only once a processed cursor covers it.
/// - `revision`: Replaced on every request, so a read settles only the request it saw.
/// - `requested_at`: ISO-8601 time of the latest request.
const CONTAINER_METADATA_REVALIDATIONS: TableDefinition = TableDefinition {
    name: "container_metadata_revalidations",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "container_metadata_revalidations" (
  "document_id" TEXT NOT NULL PRIMARY KEY,
  "advertised_update_count" INTEGER NOT NULL,
  "revision" TEXT NOT NULL,
  "requested_at" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &["advertised_update_count"],
};

/// Removed folders that a listing has named again, until their signed state is read.
///
/// The listing is unsigned and can be old, so it only asks the question: a folder
/// is shown again once its verified state gives this user access. The listing's
/// position moves on at once, so the question is stored in the same transaction.
///
/// Columns:
/// - `container_id`: Removed container that a listing named.
/// - `generation`: Removal that the listing came after, from `container_hydration_tombstones`.
///   A later removal deletes the row.
/// - `listed_row`: The listed row as JSON. Its organization, parent and access level give way
///   to the signed ones.
/// - `listed_at`: The row's server time as observed in the latest listing.
/// - `root_lane`: Whether the root lane listed it, so that it is shown without its parent.
/// - `tries`: Reads in this session that settled nothing. At 5 the folder waits for a new
///   listing or the next start.
const CONTAINER_RESTORATIONS: TableDefinition = TableDefinition {
    name: "container_restorations",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "container_restorations" (
  "container_id" TEXT NOT NULL PRIMARY KEY,
  "generation" INTEGER NOT NULL,
  "listed_row" TEXT NOT NULL,
  "listed_at" TEXT NOT NULL,
  "root_lane" INTEGER NOT NULL DEFAULT 0,
  "tries" INTEGER NOT NULL DEFAULT 0
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Roles that a listing gives to folders whose signed head this device has not
/// verified. A role decides where the app puts deleted notes and contacts, so
/// `containers.system_slot` takes it only from a signed head. Until then the
/// claim says that the account may already have the folder, and no second one
/// may be created.
///
/// Columns:
/// - `container_id`: Folder the listing named.
/// - `system_slot`: Slot the listing gives it.
const CONTAINER_ROLE_CLAIMS: TableDefinition = TableDefinition {
    name: "container_role_claims",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "container_role_claims" (
  "container_id" TEXT NOT NULL PRIMARY KEY,
  "system_slot" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Roles that this device believed a folder to have until its signed head said
/// otherwise, or listed roles already checked and found absent on that folder.
/// Believed rows (`is_believed = 1`) name the role that the unsent documents
/// held in that folder wait for.
///
/// Columns:
/// - `container_id`: Folder that lost or lacked the role.
/// - `system_slot`: Slot it was taken for or listed as.
/// - `is_believed`: `1` when this device held that role on the folder; `0` for
///   a listed-only decoy already checked and refuted.
const REFUTED_CONTAINER_ROLES: TableDefinition = TableDefinition {
    name: "refuted_container_roles",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "refuted_container_roles" (
  "container_id" TEXT NOT NULL,
  "system_slot" TEXT NOT NULL,
  "is_believed" INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY ("container_id", "system_slot")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Materialized local container tree.
///
/// Container rows describe the tree and its encrypted metadata document;
/// metadata rows live in `documents`. Lists show a container's server
/// timestamps once it has synced, and its local timestamps before.
/// `(parentId) where parentId is not null` serves child-folder listings.
///
/// Columns:
/// - `id`: Container id; the primary key for structural lookups.
/// - `organization_id`: Organization that owns the container.
/// - `parent_id`: Parent container id; null for a top-level root.
/// - `metadata_document_id`: Server id of the container's encrypted metadata document, whose record
///   is the `documents` row with `appKind` `container-metadata` and the
///   container id as `localId`. Null until known, such as for a create still
///   waiting to sync, and cleared by a remote reset.
/// - `system_slot`: Opaque app-owned slot naming a system folder, such as an organization's
///   Trash: `sys_v1_` and a base64url SHA-256 digest. Comes from this device's
///   own create or a verified signed head, never from a listing. Null for
///   ordinary folders.
/// - `display_name`: Name decrypted from the metadata document. Null falls back to `/` for a
///   root and `Untitled` otherwise when the row is read.
/// - `icon`: Icon decrypted from the metadata document; null when none is set.
/// - `effective_access_level`: This user's access to the container as the server lists it: `read`,
///   `write`, or `admin`. Defaults to `read`, and readers treat an unknown
///   value as `read`; a container created on this device is `admin`.
/// - `root_lane_member`: Whether the container is listed by the root lane: always true for a
///   top-level root, and true for a nested container granted to the user
///   directly. A completed root-lane membership sweep sets and clears it.
/// - `local_created_at`: ISO-8601 creation time recorded when the row is first inserted; later
///   saves keep it.
/// - `local_updated_at`: ISO-8601 time of the last local change. Hydration moves it to the
///   server's `updatedAt` unless a pending local metadata or structural
///   change is newer.
/// - `server_created_at`: ISO-8601 server creation time; null until the container has synced,
///   and cleared by a remote reset.
/// - `server_updated_at`: ISO-8601 server update time; null until the container has synced, and
///   cleared by a remote reset or when the container is re-homed to another
///   organization or metadata document.
const CONTAINERS: TableDefinition = TableDefinition {
    name: "containers",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "containers" (
  "id" TEXT PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "parent_id" TEXT,
  "metadata_document_id" TEXT,
  "system_slot" TEXT,
  "display_name" TEXT,
  "icon" TEXT,
  "effective_access_level" TEXT NOT NULL DEFAULT 'read',
  "root_lane_member" INTEGER NOT NULL DEFAULT 0,
  "local_created_at" TEXT NOT NULL,
  "local_updated_at" TEXT NOT NULL,
  "server_created_at" TEXT,
  "server_updated_at" TEXT
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "containers_parent_idx" ON "containers" ("parent_id") WHERE "parent_id" IS NOT NULL"#,
        r#"CREATE INDEX IF NOT EXISTS "containers_metadata_document_idx" ON "containers" ("metadata_document_id") WHERE "metadata_document_id" IS NOT NULL"#,
    ],
    required_columns: &["display_name", "icon", "root_lane_member"],
};

/// Organization attribution for container metadata retained after access loss.
/// The container row is removed on revocation, so this marker retains the
/// organization scope needed by a later access-restoration sweep.
///
/// Columns:
/// - `container_id`: Removed container whose metadata document rows are retained.
/// - `organization_id`: Organization the retained metadata is attributed to; the restoration
///   sweep runs per organization.
/// - `retained_at`: ISO-8601 time the container was removed and its metadata retained.
const DORMANT_CONTAINER_METADATA: TableDefinition = TableDefinition {
    name: "dormant_container_metadata",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "dormant_container_metadata" (
  "container_id" TEXT NOT NULL PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "retained_at" TEXT NOT NULL
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "dormant_container_metadata_organization_idx" ON "dormant_container_metadata" ("organization_id", "container_id")"#,
    ],
    required_columns: &[],
};

/// Durable request for a post-access-restoration crawl and sweep. Attempt state
/// enforces exponential backoff and a bounded retry budget across restarts.
///
/// Columns:
/// - `organization_id`: Organization to sweep: one that still has `dormantContainerMetadata`
///   rows when the request is made.
/// - `requester_user_id`: Signed-in user who requested the sweep; each user runs their own.
/// - `generation`: Request counter: 1 at first, raised by each new request, which also
///   resets the attempts. Claims and completion match it, so a stale run
///   cannot settle a newer request.
/// - `attempt_count`: Attempts claimed for this generation. Retries back off exponentially
///   from one minute up to 15 minutes; at 5 the request is retired and the
///   metadata stays dormant.
/// - `last_attempted_at`: ISO-8601 time of the latest claimed attempt; null before the first.
/// - `requested_at`: ISO-8601 time of the latest request.
const DORMANT_METADATA_SWEEP_REQUESTS: TableDefinition = TableDefinition {
    name: "dormant_metadata_sweep_requests",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "dormant_metadata_sweep_requests" (
  "organization_id" TEXT NOT NULL,
  "requester_user_id" TEXT NOT NULL,
  "generation" INTEGER NOT NULL DEFAULT 1,
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "last_attempted_at" TEXT,
  "requested_at" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "requester_user_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Organizations a held folder was re-homed away from by its own owner's signed
/// create, or by the recovery of a purged organization. That recovery also records the
/// organization under its own id, which covers the folders this device did not hold. A
/// superseded organization never returns for these ids, so a later proof binding a
/// folder back to it is rejected as a replay. Retained across remote resets.
///
/// Columns:
/// - `container_id`: Held folder that was re-homed, or the replaced organization itself.
/// - `organization_id`: Organization the folder left; binding back to it is refused.
/// - `superseded_at`: ISO-8601 time this device recorded the re-home.
const SUPERSEDED_CONTAINER_BINDINGS: TableDefinition = TableDefinition {
    name: "superseded_container_bindings",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "superseded_container_bindings" (
  "container_id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "superseded_at" TEXT NOT NULL,
  PRIMARY KEY ("container_id", "organization_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Durable verified creator roles for the session user's personal roots and
/// direct system children. Written exclusively after full cryptographic
/// destination verification or local provisioning acknowledgement (never
/// backfilled from unverified local rows). Loaded into the durable session
/// lookup cache on cold start and consulted by local destination lookups and
/// post-merge same-org system folds until live verification runs (pre-auth
/// merges and stale-root recovery still require a live in-memory verified
/// role). An upgraded database whose table is still empty fails closed offline
/// until the first online root/child-lane verification populates it.
///
/// Columns:
/// - `organization_id`: Organization of the verified container.
/// - `container_id`: Verified container: a root (no parent, no system slot) or a system
///   folder directly under its root.
/// - `create_signer_user_id`: User who signed the container's epoch-1 `container.create`.
/// - `root_container_id`: Root of the container's path; the container itself for a root.
/// - `root_create_signer_user_id`: User who signed the root's epoch-1 `container.create`.
/// - `parent_id`: Null for a root; the root container id for a system folder.
/// - `system_slot`: System slot of a system folder; null for a root.
const VERIFIED_SESSION_ROOTS: TableDefinition = TableDefinition {
    name: "verified_session_roots",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "verified_session_roots" (
  "organization_id" TEXT NOT NULL,
  "container_id" TEXT NOT NULL,
  "create_signer_user_id" TEXT NOT NULL,
  "root_container_id" TEXT NOT NULL,
  "root_create_signer_user_id" TEXT NOT NULL,
  "parent_id" TEXT,
  "system_slot" TEXT,
  PRIMARY KEY ("organization_id", "container_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Self-verifying ML-DSA-87-signed epoch-1 `container.create` statements for
/// personal-organization root folders, carried across local backups so a new
/// device with the user's own root signing key can verify which restored folder
/// is the user's personal root offline before its first sign-in.
///
/// Nothing in the engine trusts a row in this table without re-verifying the
/// ML-DSA-87 signature, body hash, root topology (`parentContainerId == null`,
/// `systemSlot == null`, `previousManifestHash == null`), and personal
/// organization binding against the active user's own root signing public key.
///
/// Columns:
/// - `organization_id`: Personal organization id derived from `container_id`.
/// - `container_id`: Root container id created at registration.
/// - `signer_user_id`: User id recorded in the signed `container.create` event.
/// - `signer_key_fingerprint`: Hex SHA-256 of the root signing public key that signed the event.
/// - `event_json`: Canonical JSON of the signed epoch-1 `AccessEvent`.
/// - `body_json`: Canonical JSON of the epoch-1 `container.create` event body.
/// - `updated_at`: ISO-8601 timestamp when the proof was stored locally.
const PERSONAL_ROOT_PROOFS: TableDefinition = TableDefinition {
    name: "personal_root_proofs",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "personal_root_proofs" (
  "organization_id" TEXT NOT NULL,
  "container_id" TEXT NOT NULL,
  "signer_user_id" TEXT NOT NULL,
  "signer_key_fingerprint" TEXT NOT NULL,
  "event_json" TEXT NOT NULL,
  "body_json" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "container_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Verified access-event provenance ledger for containers (`container.*`) and
/// document link-sets / purges (`document.link`, `document.unlink`,
/// `document.purge`) (`#4643` Phase 4b).
///
/// Written exclusively inside the same verified savepoint that accepts signed
/// manifest bundles, `VouchedUsers`, and monotonic checkpoints. Never trusted
/// for key wrapping, authorization, or anti-rollback enforcement.
///
/// Columns:
/// - `object_kind` / `object_id` / `event_hash`: Composite primary key
///   (`object_kind` is `container` or `document`).
/// - `organization_id`: Owning organization id.
/// - `epoch`: Manifest epoch (`0` for terminal `container.delete` / `document.purge`
///   events when no epoch is carried).
/// - `manifest_hash` / `previous_manifest_hash`: Verified manifest hashes
///   (`manifest_hash` is null for terminal delete/purge events).
/// - `event_id` / `event_type`: Access event identifier and event type.
/// - `signer_user_id` / `signer_device_id` / `signer_key_fingerprint` /
///   `signed_at`: Verified ML-DSA-87 event signer identity and timestamp.
/// - `detail_json`: Canonical JSON summary of event target fields (e.g.
///   `containerId`, `parentContainerId`, `subjectType`, `subjectId`,
///   `accessLevel`).
/// - `transparency_log_id` / `transparency_tree_size` /
///   `transparency_leaf_index`: Nullable `#3771` Gate 3 transparency coords.
pub(in crate::schema) const CONTAINER_VERIFIED_ATTRIBUTION: TableDefinition = TableDefinition {
    name: "container_verified_attribution",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "container_verified_attribution" (
  "object_kind" TEXT NOT NULL,
  "object_id" TEXT NOT NULL,
  "event_hash" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "epoch" INTEGER NOT NULL,
  "manifest_hash" TEXT,
  "previous_manifest_hash" TEXT,
  "event_id" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "signer_user_id" TEXT NOT NULL,
  "signer_device_id" TEXT NOT NULL,
  "signer_key_fingerprint" TEXT NOT NULL,
  "signed_at" TEXT NOT NULL,
  "detail_json" TEXT NOT NULL DEFAULT '{}',
  "transparency_log_id" TEXT,
  "transparency_tree_size" INTEGER,
  "transparency_leaf_index" INTEGER,
  PRIMARY KEY ("object_kind", "object_id", "event_hash")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "container_verified_attribution_object_epoch_idx" ON "container_verified_attribution" ("object_kind", "object_id", "epoch", "signed_at")"#,
    ],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    CONTAINER_DOCUMENT_TOMBSTONE_HOLDS,
    CONTAINER_HYDRATION_TOMBSTONES,
    CONTAINER_METADATA_REVALIDATIONS,
    CONTAINER_RESTORATIONS,
    CONTAINER_ROLE_CLAIMS,
    CONTAINER_VERIFIED_ATTRIBUTION,
    REFUTED_CONTAINER_ROLES,
    CONTAINERS,
    DORMANT_CONTAINER_METADATA,
    DORMANT_METADATA_SWEEP_REQUESTS,
    PERSONAL_ROOT_PROOFS,
    SUPERSEDED_CONTAINER_BINDINGS,
    VERIFIED_SESSION_ROOTS,
];
