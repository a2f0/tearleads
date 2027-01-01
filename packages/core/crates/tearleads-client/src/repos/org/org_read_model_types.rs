//! Data types for organization read-model projections and presentation denials.

use crate::repos::table_row;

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

table_row! { OrgReadModelStateRow in "organization_read_model_state" =>
    organization_id, cursor, profile_document_id, member_group_id, member_group_state_hash,
    organization_state_hash, organization_state_version, organization_key_epoch,
    organization_key_fingerprint, organization_member_count, updated_at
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

/// Status of a directory user in `organization_read_model_directory_users`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OrgDirectoryUserStatus {
    /// Active member (`"active"`).
    Active,
    /// Disabled member (`"disabled"`).
    Disabled,
}

impl OrgDirectoryUserStatus {
    /// Canonical SQL representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Disabled => "disabled",
        }
    }

    /// Parses SQL representation.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "active" => Some(Self::Active),
            "disabled" => Some(Self::Disabled),
            _ => None,
        }
    }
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
    /// Active vs disabled member status.
    pub status: OrgDirectoryUserStatus,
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
    /// The epoch of the member's newest key as the server says it, which nobody signed. It is
    /// a reason to read their devices, and never a key.
    pub user_key_epoch: Option<i64>,
}

/// Verified policy state metadata attached to a stateful group row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgGroupVerifiedState {
    /// Verified group policy state hash.
    pub state_hash: String,
    /// Verified group policy state version (`> 0`).
    pub state_version: i64,
    /// Verified group key epoch (`> 0`).
    pub key_epoch: i64,
    /// Verified group key fingerprint.
    pub key_fingerprint: String,
    /// Verified group member count (`>= 0`).
    pub member_count: i64,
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
    /// Name of a built-in group. A custom group's is empty here, and stored in
    /// `organization_group_names` once this device has read it.
    pub name: String,
    /// ISO-8601 creation timestamp.
    pub created_at: String,
    /// Whether this is a built-in system group.
    pub is_builtin: bool,
    /// Verified policy state when this group is stateful (`None` for stateless groups).
    pub verified_state: Option<OrgGroupVerifiedState>,
    /// State hash bound to currently stored `organization_read_model_group_members`.
    pub members_state_hash: Option<String>,
}

/// Role of a group member in `organization_read_model_group_members`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OrgGroupMemberRole {
    /// Regular member (`"member"`).
    Member,
    /// Group administrator (`"admin"`).
    Admin,
}

impl OrgGroupMemberRole {
    /// Canonical SQL representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Member => "member",
            Self::Admin => "admin",
        }
    }

    /// Parses SQL representation.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "member" => Some(Self::Member),
            "admin" => Some(Self::Admin),
            _ => None,
        }
    }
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
    /// Member vs admin role.
    pub role: OrgGroupMemberRole,
}

/// Typed subject binding for a container grant projection row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrgContainerGrantSubject {
    /// User-targeted container grant (`subject_type = "user"`).
    User {
        /// Subject user id.
        id: String,
        /// Optional verified signing key fingerprint.
        signing_key_fingerprint: Option<String>,
    },
    /// Group-targeted container grant (`subject_type = "group"`).
    Group {
        /// Subject group id.
        id: String,
    },
}

impl OrgContainerGrantSubject {
    /// Canonical SQL `subject_type` discriminator.
    #[must_use]
    pub const fn subject_type(&self) -> &'static str {
        match self {
            Self::User { .. } => "user",
            Self::Group { .. } => "group",
        }
    }

    /// Subject identifier (`user_id` or `group_id`).
    #[must_use]
    pub fn subject_id(&self) -> &str {
        match self {
            Self::User { id, .. } | Self::Group { id } => id.as_str(),
        }
    }
}

/// Container grant projection row in `organization_read_model_container_grants`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgContainerGrantRow {
    /// Organization id.
    pub organization_id: String,
    /// Container id.
    pub container_id: String,
    /// Typed user or group grant subject.
    pub subject: OrgContainerGrantSubject,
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
