//! Canonical SQLite tables for sync watermarks, lane revalidations, local intents, local
//! sync notices, and the folders that a key change left out.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Per-lane sync state for container data: the server cursor and the local
/// freshness marker share one row per lane.
///
/// Container sync is split into lanes, such as a parent-container child lane or
/// a container-document membership lane. The cursor lets the next request
/// resume without replaying the entire tree. The freshness marker records the
/// last fully drained check independently of the cursor: empty server
/// responses do not always carry a new watermark, but startup still needs to
/// know that it recently checked the lane before polling again.
///
/// Indexes:
/// - `(laneKind, laneId)` is the primary key and stores one row per lane.
///
/// Columns:
/// - `lane_kind`: Sync lane category, such as `container_parent` or
///   `container_documents`. `container_organization` stores the organization
///   of a folder whose row was removed, with the time that row was made. Earlier
///   builds also wrote `container_restoration` and `container_quarantine_parent`
///   rows, which nothing reads any more.
/// - `lane_id`: Lane identity. Root parent sync uses `root`, child sync uses a
///   parent-prefixed container id, and document lanes use the container id.
/// - `watermark_updated_at`: Server `updatedAt` value for the stored watermark;
///   null until a watermark is saved.
/// - `watermark_id`: Server id tie-breaker for the stored watermark; null
///   exactly when `watermarkUpdatedAt` is.
/// - `cursor_format`: SDK format that applied the saved watermark.
/// - `updated_at`: Local timestamp for when the cursor was saved.
/// - `checked_at`: Local timestamp for the most recent fully drained lane check;
///   null until one completes. On a `container_documents` lane it marks the
///   lane settled: an applied listing left no candidate pending. A lane
///   without it still owes a listing, which the reconciler resumes at start
///   (see `documentLaneDiscovery.ts`).
const CONTAINER_SYNC_WATERMARKS: TableDefinition = TableDefinition {
    name: "container_sync_watermarks",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "container_sync_watermarks" (
  "lane_kind" TEXT NOT NULL,
  "lane_id" TEXT NOT NULL,
  "watermark_updated_at" TEXT,
  "watermark_id" TEXT,
  "cursor_format" INTEGER NOT NULL DEFAULT 1,
  "updated_at" TEXT,
  "checked_at" TEXT,
  PRIMARY KEY ("lane_kind", "lane_id")
)"#,
    indexes: &[],
    required_columns: &["checked_at", "cursor_format"],
};

/// Containers whose document lane a tree listing showed may have moved, and
/// that still owe a listing. Every server write that changes what a
/// container's document lane returns republishes the container's row, so a
/// tree listing that is served the row owes the lane one listing. The catch-up
/// after an acknowledged connection lists only the lanes owed here, and the
/// lanes that never settled, instead of every lane it knows. The row is
/// written before the serving lane's watermark advances past the container's
/// row, so a restart before the listing still owes it.
///
/// Columns:
/// - `container_id`: The container whose document lane is owed a listing.
/// - `revision`: Replaced on every request. A listing settles only the
///   request it read before it began: a listing already in flight when the
///   row was served may have been answered before the change behind it.
/// - `requested_at`: When this device last recorded the request.
const DOCUMENT_LANE_REVALIDATIONS: TableDefinition = TableDefinition {
    name: "document_lane_revalidations",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_lane_revalidations" (
  "container_id" TEXT NOT NULL PRIMARY KEY,
  "revision" TEXT NOT NULL,
  "requested_at" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Device-first structural writes waiting for remote replay: container creates,
/// container moves, and document placement (move and link) intents.
///
/// Every lane shares one revision protocol: `id` is rewritten on each enqueue or
/// repair, settlement compares `(id, updatedAt)` before acting, and replay runs
/// in `createdAt` order. Remote reset deletes the scoped intents of every lane
/// (and re-queues creates for surviving containers); nothing here survives a
/// reset. Durable requests that must survive reset (the principal mutation
/// journal and organization provisioning attempts) live in their own tables.
///
/// Indexes:
/// - `(lane, subjectId)` is unique so repeated enqueues coalesce per lane.
/// - `(lane, syncStatus, createdAt)` lists a lane's queue in order.
///
/// Columns:
/// - `id`: Revision token and primary key.
/// - `lane`: One of `LOCAL_INTENT_LANES`.
/// - `intent_type`: `container.create`, `container.create.restored` for one out of a
///   backup, `container.move`, `document.move`, or `document.link`. A placement intent
///   switches between the last two in place.
/// - `subject_id`: Container id for container lanes, server document id for the
///   placement lane.
/// - `local_id`: Local document row the placement intent updates; null for
///   container lanes.
/// - `target_container_id`: Desired parent (container lanes) or target container
///   (placement lane).
/// - `source_container_id`: Parent observed when a container move was first
///   queued, or the source container a document move unlinks.
/// - `replace_linked_containers`: Placement only — the final remote link set is
///   only the target container.
/// - `remote_container_id` / `remote_metadata_document_id` / `remote_metadata_access_state_hash`: Remote identities a container create
///   records once accepted.
/// - `sync_status`: Lane-specific state (`pending`/`synced` for creates,
///   `pending`/`blocked` for container moves, `pending`/`blocked`/`denied`/
///   `unavailable` for placements).
/// - `hold_kind` / `hold_since`: Typed hold on a pending container create
///   (`awaiting_parent_listing` with `holdSince`, `slot_taken`, or
///   `path_too_deep`), `placement_reconciled` on a parked `document.placement`
///   intent whose local links already match the verified server head, or
///   `cancelled` on a cancelled move waiting for one fresh server read, keeping
///   `lastError` strictly for real replay failures.
/// - `failure_code`: Closed `SyncRefusalCode` persisted alongside `lastError`.
/// - `last_error` / `last_attempted_at`: Replay diagnostics.
/// - `created_at`: FIFO replay order.
/// - `updated_at`: ISO-8601 time of the last target or status change.
const LOCAL_INTENTS: TableDefinition = TableDefinition {
    name: "local_intents",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "local_intents" (
  "id" TEXT PRIMARY KEY,
  "lane" TEXT NOT NULL,
  "intent_type" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "local_id" TEXT,
  "target_container_id" TEXT NOT NULL,
  "source_container_id" TEXT,
  "replace_linked_containers" INTEGER NOT NULL DEFAULT 0,
  "remote_container_id" TEXT,
  "remote_metadata_document_id" TEXT,
  "remote_metadata_access_state_hash" TEXT,
  "sync_status" TEXT NOT NULL,
  "hold_kind" TEXT,
  "hold_since" TEXT,
  "failure_code" TEXT,
  "last_error" TEXT,
  "last_attempted_at" TEXT,
  "created_at" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  UNIQUE ("lane", "subject_id")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "local_intents_lane_status_created_idx" ON "local_intents" ("lane", "sync_status", "created_at")"#,
    ],
    required_columns: &["failure_code"],
};

/// Payload-free, device-local notices for automatic sync actions that leave no
/// queued write behind (such as reverting a folder move that exceeded a hard
/// structural bound). Listed in `DEVICE_LOCAL_TABLE_NAMES` so backups never
/// export or restore rows from another install.
///
/// Columns:
/// - `id`: Notice id: a random UUID unless the writer supplies one.
/// - `kind`: What the notice is about. `container_move_reverted` and
///   `group_change_not_made` are stored here, and a row of an unknown kind is skipped when
///   notices are listed.
/// - `organization_id`: Organization of the affected object, or null when it has none. A
///   listing shows the current organization's notices and those with none,
///   plus, when given the accessible organizations, those whose organization
///   is not among them.
/// - `object_id`: Id of the affected object, such as the folder whose move reverted.
/// - `refusal_code`: Sync refusal code (`SyncRefusalCode`) that explains the action. An
///   unknown code reads as `server_rejected`.
/// - `message`: User-facing explanation, such as why a folder move was reverted.
/// - `created_at`: When the notice was recorded, as ISO-8601 text. Only the newest 200
///   notices are kept.
const LOCAL_SYNC_NOTICES: TableDefinition = TableDefinition {
    name: "local_sync_notices",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "local_sync_notices" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "kind" TEXT NOT NULL,
  "organization_id" TEXT,
  "object_id" TEXT NOT NULL,
  "refusal_code" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "created_at" TEXT NOT NULL
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "local_sync_notices_created_at_idx" ON "local_sync_notices" ("created_at")"#,
    ],
    required_columns: &[],
};

/// Folders that a key change left out, because the server said that they were
/// deleted. A group that loses a member or a device gets a new key, and so does every
/// folder it can open, except these. Device-local, like `local_sync_notices`.
///
/// A folder that the server lists as deleted is put here before any key change, only to
/// keep its name: its row in `containers` goes at once, and the notice needs the name
/// later. A folder that this device merely lost access to is not put here.
///
/// Columns:
/// - `container_id`: The folder. Its row goes once it has a new key after all.
/// - `organization_id`: Organization of the folder. One notice names all of them.
/// - `name`: Name this device last knew the folder by, or null.
/// - `state`: `name_kept`, `left_out` or `dismissed`. `name_kept`: no key change has left
///   the folder out, and no notice names it. The row goes with the next key change after
///   which no group has a grant to the folder, when the user logs out, and with a remote
///   reset. `left_out`: a key change left it out, and the notice names it. `dismissed`:
///   the user has dismissed that notice. The row stays, so a later key change does not
///   report the folder again.
/// - `recorded_at`: When the name was kept, or when the folder was first left out, as
///   ISO-8601 text.
const FOLDERS_LEFT_OUT: TableDefinition = TableDefinition {
    name: "folders_left_out",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "folders_left_out" (
  "container_id" TEXT NOT NULL PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "name" TEXT,
  "state" TEXT NOT NULL,
  "recorded_at" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    CONTAINER_SYNC_WATERMARKS,
    DOCUMENT_LANE_REVALIDATIONS,
    FOLDERS_LEFT_OUT,
    LOCAL_INTENTS,
    LOCAL_SYNC_NOTICES,
];
