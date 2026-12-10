//! Data types for organization read-model projections and presentation denials.

/// Projection scope stored in `organization_presentation_denials.projection`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OrgPresentationProjection {
    /// Organization directory/groups/grants read model (`"readModel"`).
    ReadModel,
    /// Organization data usage snapshot (`"usage"`).
    Usage,
}

impl OrgPresentationProjection {
    /// Canonical SQL representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReadModel => "readModel",
            Self::Usage => "usage",
        }
    }

    /// Parses SQL representation.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "readModel" => Some(Self::ReadModel),
            "usage" => Some(Self::Usage),
            _ => None,
        }
    }
}

/// Shared organization read-model header row in `organization_read_model_state`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgReadModelStateRow {
    /// Organization id (primary key).
    pub organization_id: String,
    /// Shared server read-model cursor.
    pub cursor: String,
    /// Optional organization profile document id.
    pub profile_document_id: Option<String>,
    /// Reserved Members group id.
    pub member_group_id: String,
    /// Verified state hash for the reserved Members group.
    pub member_group_state_hash: String,
    /// Verified organization policy state hash.
    pub organization_state_hash: String,
    /// Verified organization policy version.
    pub organization_state_version: i64,
    /// Verified organization key epoch.
    pub organization_key_epoch: i64,
    /// Verified organization key fingerprint.
    pub organization_key_fingerprint: String,
    /// Verified organization member count.
    pub organization_member_count: i64,
    /// ISO-8601 updated timestamp.
    pub updated_at: String,
}

/// Requester-scoped read-model row in `organization_read_model_requesters`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgReadModelRequesterRow {
    /// Organization id.
    pub organization_id: String,
    /// Requester user id.
    pub user_id: String,
    /// Whether this requester is an organization admin.
    pub is_org_admin: bool,
    /// Cursor acknowledged for this requester.
    pub applied_cursor: String,
    /// ISO-8601 updated timestamp.
    pub updated_at: String,
}

/// Directory member row in `organization_read_model_directory_users`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgDirectoryUserRow {
    /// Organization id.
    pub organization_id: String,
    /// Member user id.
    pub user_id: String,
    /// Server-assigned display order.
    pub sort_order: i64,
    /// Verified signing key fingerprint.
    pub signing_key_fingerprint: String,
    /// Verified encapsulation key fingerprint.
    pub encapsulation_key_fingerprint: String,
    /// Whether this user owns the personal organization.
    pub is_personal_organization_owner: bool,
    /// ISO-8601 creation timestamp.
    pub created_at: String,
    /// Status (`"active"` | `"disabled"`).
    pub status: String,
    /// Optional profile document id.
    pub profile_document_id: Option<String>,
    /// ISO-8601 join timestamp.
    pub joined_at: String,
    /// ISO-8601 updated timestamp.
    pub updated_at: String,
    /// Optional ISO-8601 disabled timestamp.
    pub disabled_at: Option<String>,
    /// Optional user id that disabled this member.
    pub disabled_by_user_id: Option<String>,
    /// Optional serialized leave request JSON.
    pub leave_request: Option<String>,
    /// Whether two-factor authentication is required for this member.
    pub two_factor_required: bool,
}

/// Group catalog row in `organization_read_model_groups`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgGroupRow {
    /// Organization id.
    pub organization_id: String,
    /// Group id.
    pub group_id: String,
    /// Server-assigned display order.
    pub sort_order: i64,
    /// Display name (preserved across catalog refreshes when unchanged).
    pub name: String,
    /// ISO-8601 creation timestamp.
    pub created_at: String,
    /// Whether this is a built-in system group.
    pub is_builtin: bool,
    /// Optional verified group policy state hash.
    pub state_hash: Option<String>,
    /// Optional verified group policy state version.
    pub state_version: Option<i64>,
    /// Optional verified group key epoch.
    pub key_epoch: Option<i64>,
    /// Optional verified group key fingerprint.
    pub key_fingerprint: Option<String>,
    /// Optional verified group member count.
    pub member_count: Option<i64>,
    /// State hash bound to currently stored `organization_read_model_group_members`.
    pub members_state_hash: Option<String>,
}

/// Group membership edge row in `organization_read_model_group_members`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgGroupMemberRow {
    /// Organization id.
    pub organization_id: String,
    /// Group id.
    pub group_id: String,
    /// Member user id.
    pub user_id: String,
    /// Server-assigned display order within the group.
    pub sort_order: i64,
    /// Group state hash bound to this membership snapshot.
    pub state_hash: String,
    /// Role (`"member"` | `"admin"`).
    pub role: String,
}

/// Container grant projection row in `organization_read_model_container_grants`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgContainerGrantRow {
    /// Organization id.
    pub organization_id: String,
    /// Container id.
    pub container_id: String,
    /// Subject type (`"user"` | `"group"`).
    pub subject_type: String,
    /// Subject id (must equal `user_id` for `"user"` or `group_id` for `"group"`).
    pub subject_id: String,
    /// Server-assigned display order.
    pub sort_order: i64,
    /// Effective access level (`"read"` | `"write"` | `"admin"`).
    pub access_level: String,
    /// ISO-8601 created timestamp.
    pub created_at: String,
    /// Container tree depth.
    pub depth: i64,
    /// Whether this container is built-in.
    pub is_builtin: bool,
    /// Metadata document access epoch.
    pub metadata_access_epoch: i64,
    /// Metadata document access state hash.
    pub metadata_access_state_hash: String,
    /// Optional metadata document id.
    pub metadata_document_id: Option<String>,
    /// Optional parent container id.
    pub parent_id: Option<String>,
    /// ISO-8601 updated timestamp.
    pub updated_at: String,
    /// User id (`Some(subject_id)` when `subject_type == "user"`, else `None`).
    pub user_id: Option<String>,
    /// Optional user signing key fingerprint (`None` when `subject_type == "group"`).
    pub signing_key_fingerprint: Option<String>,
    /// Group id (`Some(subject_id)` when `subject_type == "group"`, else `None`).
    pub group_id: Option<String>,
}

/// Replacement group-membership lane batch for one group.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplacedGroupMembership {
    /// Group id.
    pub group_id: String,
    /// Verified group state hash covering `members`.
    pub state_hash: String,
    /// Complete ordered list of members at `state_hash`.
    pub members: Vec<OrgGroupMemberRow>,
}

/// Read-model response mode (`Snapshot` replaces lanes; `Delta` updates changed lanes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrgReadModelMode {
    /// Full snapshot replacing all lanes.
    Snapshot,
    /// Incremental delta against `requested_cursor`.
    Delta,
}

/// Input bundle for [`super::org_read_model::apply_org_read_model_response`].
///
/// For every ordered lane (`directory_users`, `groups`, `replaced_memberships`,
/// `grants`), the slice order is authoritative on write: each row's persisted
/// `sort_order` is assigned its 0-based index in the input slice (matching TS
/// `organizationReadModelPersistence.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyOrgReadModelInput {
    /// Organization id.
    pub organization_id: String,
    /// Requester user id.
    pub requester_user_id: String,
    /// Whether the requester is an organization admin.
    pub is_org_admin: bool,
    /// Cursor sent in the read-model request (`None` for initial snapshot).
    pub requested_cursor: Option<String>,
    /// Snapshot vs delta mode.
    pub mode: OrgReadModelMode,
    /// Next shared state row.
    pub state: OrgReadModelStateRow,
    /// Optional directory lane update (always `Some` in `Snapshot` mode).
    pub directory_users: Option<Vec<OrgDirectoryUserRow>>,
    /// Optional groups catalog update (always `Some` in `Snapshot` mode).
    pub groups: Option<Vec<OrgGroupRow>>,
    /// Replaced group memberships for this response.
    pub replaced_memberships: Vec<ReplacedGroupMembership>,
    /// Deleted group ids (must be empty in `Snapshot` mode).
    pub deleted_group_ids: Vec<String>,
    /// Optional full container-grants lane replacement.
    pub grants: Option<Vec<OrgContainerGrantRow>>,
}

/// Outcome returned by [`super::org_read_model::apply_org_read_model_response`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApplyOrgReadModelOutcome {
    /// Response applied cleanly and advanced the shared cursor.
    Applied,
    /// Stored cursor already matched `next_cursor`; requester row refreshed.
    AlreadyApplied,
    /// Stored cursor diverged from `requested_cursor`; response skipped cleanly.
    Stale,
}
