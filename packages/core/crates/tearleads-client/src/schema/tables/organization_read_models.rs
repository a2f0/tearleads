//! Canonical SQLite tables for cached organization read models and presentation denials.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Durable record of a server 403/404 for one requester's presentation
/// projection. Written before the revoked rows are purged so a purge failure
/// followed by an offline restart cannot serve the revoked projection; cleared
/// only by a successful authoritative reconcile for the same scope.
///
/// Columns:
/// - `organization_id`: Organization whose projection was denied.
/// - `requester_user_id`: Local user the server denied.
/// - `projection`: Denied projection: `readModel` (the organization read model) or
///   `usage` (the data usage snapshot).
/// - `denied_at`: ISO-8601 time of the latest denial for this scope.
const ORGANIZATION_PRESENTATION_DENIALS: TableDefinition = TableDefinition {
    name: "organization_presentation_denials",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_presentation_denials" (
  "organization_id" TEXT NOT NULL,
  "requester_user_id" TEXT NOT NULL,
  "projection" TEXT NOT NULL,
  "denied_at" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "requester_user_id", "projection")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Whole-lane container grants used only by organization presentation reads.
///
/// Columns:
/// - `organization_id`: Organization that owns the container.
/// - `container_id`: Container the grant applies to.
/// - `subject_type`: Grant subject kind: `user` or `group`.
/// - `subject_id`: Id of the granted user or group.
/// - `sort_order`: Zero-based position in the served grants list; reads sort by it.
/// - `access_level`: Granted access: `read`, `write`, or `admin`.
/// - `created_at`: ISO-8601 creation time of the container.
/// - `depth`: The container's distance from its root container; roots are `0`.
/// - `is_builtin`: True for a built-in grant: Admins on the organization's root
///   container, or Admins or Members on its metadata container.
/// - `metadata_access_epoch`: Epoch of the container's current access manifest.
/// - `metadata_access_state_hash`: Content hash of the container's current access manifest.
/// - `metadata_document_id`: Id of the container's metadata document named by that manifest; null
///   when it names none.
/// - `parent_id`: Parent container id; null for a root container.
/// - `updated_at`: ISO-8601 time the container's access manifest head last changed.
/// - `user_id`: The granted user's id for a `user` subject; null for a group.
/// - `signing_key_fingerprint`: Hex SHA-256 fingerprint of the granted user's root signing public key;
///   null for a group, or when the server knows no such user.
/// - `group_id`: The granted group's id for a `group` subject; null for a user.
const ORGANIZATION_READ_MODEL_CONTAINER_GRANTS: TableDefinition = TableDefinition {
    name: "organization_read_model_container_grants",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_read_model_container_grants" (
  "organization_id" TEXT NOT NULL,
  "container_id" TEXT NOT NULL,
  "subject_type" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "sort_order" INTEGER NOT NULL,
  "access_level" TEXT NOT NULL,
  "created_at" TEXT NOT NULL,
  "depth" INTEGER NOT NULL,
  "is_builtin" INTEGER NOT NULL,
  "metadata_access_epoch" INTEGER NOT NULL,
  "metadata_access_state_hash" TEXT NOT NULL,
  "metadata_document_id" TEXT,
  "parent_id" TEXT,
  "updated_at" TEXT NOT NULL,
  "user_id" TEXT,
  "signing_key_fingerprint" TEXT,
  "group_id" TEXT,
  PRIMARY KEY ("organization_id", "container_id", "subject_type", "subject_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Normalized organization directory rows. `isSelf` is derived at read time.
/// Rows keep key fingerprints only; keys come from the trusted identity store.
///
/// Columns:
/// - `organization_id`: Organization whose directory lists the user.
/// - `user_id`: Listed user.
/// - `sort_order`: Zero-based position in the served directory; reads sort by it.
/// - `signing_key_fingerprint`: Hex SHA-256 fingerprint of the user's root signing public key.
/// - `encapsulation_key_fingerprint`: Hex SHA-256 fingerprint of the user's encapsulation public key.
/// - `is_personal_organization_owner`: True when this organization is the user's personal organization.
/// - `created_at`: ISO-8601 creation time of the user's account.
/// - `status`: Roster status: `active` or `disabled`.
/// - `profile_document_id`: Id of the member's encrypted roster profile document, or null.
/// - `joined_at`: ISO-8601 time the user first appeared in the organization's roster.
/// - `updated_at`: ISO-8601 time the server last changed the roster entry.
/// - `disabled_at`: ISO-8601 time the member was disabled; null while active.
/// - `disabled_by_user_id`: User who disabled the member; null while active or when the server
///   recorded none.
/// - `leave_request`: A pending leave request, as JSON, exactly as the server sent it. It is
///   shown only while `organization_leave_request_checks` holds a current check for it.
/// - `two_factor_required`: An administrator requires this member to sign in with two-factor.
/// - `user_key_epoch`: Epoch of the member's newest key as the server says it. A reason to read
///   and verify their devices, never a key; null if the server or an older app left it out.
const ORGANIZATION_READ_MODEL_DIRECTORY_USERS: TableDefinition = TableDefinition {
    name: "organization_read_model_directory_users",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_read_model_directory_users" (
  "organization_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "sort_order" INTEGER NOT NULL,
  "signing_key_fingerprint" TEXT NOT NULL,
  "encapsulation_key_fingerprint" TEXT NOT NULL,
  "is_personal_organization_owner" INTEGER NOT NULL,
  "created_at" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "profile_document_id" TEXT,
  "joined_at" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  "disabled_at" TEXT,
  "disabled_by_user_id" TEXT,
  "leave_request" TEXT,
  "user_key_epoch" INTEGER,
  "two_factor_required" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("organization_id", "user_id")
)"#,
    indexes: &[],
    required_columns: &["is_personal_organization_owner", "two_factor_required"],
};

/// Direct users bound to the exact state of their group's membership head.
/// Public keys are not repeated here; the directory lane holds them per user.
///
/// Columns:
/// - `organization_id`: Organization that owns the group.
/// - `group_id`: Group the user directly belongs to.
/// - `user_id`: Member user.
/// - `sort_order`: Zero-based position in the group's served member list.
/// - `state_hash`: State hash of the membership head the row was delivered with; it must
///   match the head bound for the group.
/// - `role`: Member's role in the group: `member` or `admin`.
const ORGANIZATION_READ_MODEL_GROUP_MEMBERS: TableDefinition = TableDefinition {
    name: "organization_read_model_group_members",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_read_model_group_members" (
  "organization_id" TEXT NOT NULL,
  "group_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "sort_order" INTEGER NOT NULL,
  "state_hash" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "group_id", "user_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Normalized visible organization group summaries. The state columns are the
/// group's exact policy head, all null for a stateless group.
/// `members_state_hash` is the state hash of the membership head delivered for
/// the group, null until the groupMemberships lane covers it.
///
/// Columns:
/// - `organization_id`: Organization that owns the group.
/// - `group_id`: Group id.
/// - `sort_order`: Zero-based position in the served group catalog; reads sort by it.
/// - `name`: Name of a built-in group. Empty for a custom group, whose name is in
///   `organization_group_names`.
/// - `created_at`: ISO-8601 time the server created the group.
/// - `is_builtin`: True for the reserved Admins group.
/// - `state_hash`: State hash of the group's current policy state.
/// - `state_version`: Version number of that policy state.
/// - `key_epoch`: Key epoch of that policy state.
/// - `key_fingerprint`: Hex SHA-256 fingerprint of the group's encapsulation public key at
///   that epoch.
/// - `member_count`: Member count that policy state commits to; the stored member rows
///   must match it.
/// - `members_state_hash`: State hash of the membership head the groupMemberships lane bound.
const ORGANIZATION_READ_MODEL_GROUPS: TableDefinition = TableDefinition {
    name: "organization_read_model_groups",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_read_model_groups" (
  "organization_id" TEXT NOT NULL,
  "group_id" TEXT NOT NULL,
  "sort_order" INTEGER NOT NULL,
  "name" TEXT NOT NULL,
  "created_at" TEXT NOT NULL,
  "is_builtin" INTEGER NOT NULL,
  "state_hash" TEXT,
  "state_version" INTEGER,
  "key_epoch" INTEGER,
  "key_fingerprint" TEXT,
  "member_count" INTEGER,
  "members_state_hash" TEXT,
  PRIMARY KEY ("organization_id", "group_id")
)"#,
    indexes: &[],
    required_columns: &["key_fingerprint", "members_state_hash"],
};

/// Requester-scoped fields that must not become organization-global state.
///
/// Columns:
/// - `organization_id`: Organization the requester read.
/// - `user_id`: Local user whose responses this row tracks. Applying a directory lane
///   prunes the rows of other users it no longer lists as active.
/// - `is_org_admin`: Whether the last applied response reported the user as an
///   organization admin.
/// - `applied_cursor`: The response cursor this requester last applied. The organization row's
///   cursor proves only that some requester applied shared lanes.
/// - `updated_at`: ISO-8601 time this device last applied a response for the user.
const ORGANIZATION_READ_MODEL_REQUESTERS: TableDefinition = TableDefinition {
    name: "organization_read_model_requesters",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_read_model_requesters" (
  "organization_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "is_org_admin" INTEGER NOT NULL,
  "applied_cursor" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "user_id")
)"#,
    indexes: &[],
    required_columns: &["applied_cursor"],
};

/// Cursor and lane-level fields for one locally projected organization: the
/// exact organization policy head, and the state hash of the reserved Members
/// group's membership head, which the group catalog does not list.
///
/// Columns:
/// - `organization_id`: Organization this projection describes.
/// - `cursor`: `nextCursor` of the last read-model page applied, shared by every
///   requester on this device. The next reconcile requests from it.
/// - `profile_document_id`: Id of the organization's encrypted profile document, from the
///   directory lane; null when the organization has none.
/// - `member_group_id`: Id of the reserved Members group.
/// - `member_group_state_hash`: State hash of the Members group's delivered membership head.
/// - `organization_state_hash`: State hash of the organization's current policy state.
/// - `organization_state_version`: Version number of that policy state; genesis is `1`.
/// - `organization_key_epoch`: Key epoch of that policy state.
/// - `organization_key_fingerprint`: Hex SHA-256 fingerprint of the organization's encapsulation public key
///   at that epoch.
/// - `organization_member_count`: Member count that policy state commits to.
/// - `updated_at`: ISO-8601 time this device last applied a page that changed the row.
const ORGANIZATION_READ_MODEL_STATE: TableDefinition = TableDefinition {
    name: "organization_read_model_state",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_read_model_state" (
  "organization_id" TEXT NOT NULL PRIMARY KEY,
  "cursor" TEXT NOT NULL,
  "profile_document_id" TEXT,
  "member_group_id" TEXT NOT NULL,
  "member_group_state_hash" TEXT NOT NULL,
  "organization_state_hash" TEXT NOT NULL,
  "organization_state_version" INTEGER NOT NULL,
  "organization_key_epoch" INTEGER NOT NULL,
  "organization_key_fingerprint" TEXT NOT NULL,
  "organization_member_count" INTEGER NOT NULL,
  "updated_at" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &["member_group_state_hash", "organization_state_hash"],
};

/// What this device found when it checked a member's pending leave request. The
/// check counts only for the same request, the same Members head, and as long as
/// no newer device chain of the member is known.
///
/// Columns:
/// - `organization_id`: Organization the member asked to leave.
/// - `user_id`: Member whose directory entry carries the request.
/// - `request`: The request as JSON, exactly as it was checked.
/// - `members_state_hash`: State hash of the verified Members head it was judged against.
/// - `identity_trust_domain`: API origin the member's identity belongs to.
/// - `root_signing_key_fingerprint`: Hex SHA-256 fingerprint of the member's root
///   signing key when judged against a device chain; null for root-signed or refused checks.
/// - `root_recovery_key_fingerprint`: Hex SHA-256 fingerprint of the member's root
///   recovery key when judged against a device chain; null for root-signed or refused checks.
/// - `device_chain_version`: Version of the member's verified device chain it was judged
///   against; null when the root key signed the request.
/// - `genuine`: The member signed it during their current membership.
const ORGANIZATION_LEAVE_REQUEST_CHECKS: TableDefinition = TableDefinition {
    name: "organization_leave_request_checks",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_leave_request_checks" (
  "organization_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "request" TEXT NOT NULL,
  "members_state_hash" TEXT NOT NULL,
  "identity_trust_domain" TEXT NOT NULL,
  "root_signing_key_fingerprint" TEXT,
  "root_recovery_key_fingerprint" TEXT,
  "device_chain_version" INTEGER,
  "genuine" INTEGER NOT NULL,
  PRIMARY KEY ("organization_id", "user_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Names of custom groups, as this device read them out of signed policies. A group
/// without a row, or whose row is of an older state, is still to be read.
///
/// Columns:
/// - `organization_id`: Organization that the group belongs to.
/// - `group_id`: The custom group.
/// - `state_hash`: The group's signed state that the name was read from.
/// - `name`: The name; null when nobody can read the one in that state.
const ORGANIZATION_GROUP_NAMES: TableDefinition = TableDefinition {
    name: "organization_group_names",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_group_names" (
  "organization_id" TEXT NOT NULL,
  "group_id" TEXT NOT NULL,
  "state_hash" TEXT NOT NULL,
  "name" TEXT,
  PRIMARY KEY ("organization_id", "group_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    ORGANIZATION_GROUP_NAMES,
    ORGANIZATION_LEAVE_REQUEST_CHECKS,
    ORGANIZATION_PRESENTATION_DENIALS,
    ORGANIZATION_READ_MODEL_CONTAINER_GRANTS,
    ORGANIZATION_READ_MODEL_DIRECTORY_USERS,
    ORGANIZATION_READ_MODEL_GROUP_MEMBERS,
    ORGANIZATION_READ_MODEL_GROUPS,
    ORGANIZATION_READ_MODEL_REQUESTERS,
    ORGANIZATION_READ_MODEL_STATE,
];
