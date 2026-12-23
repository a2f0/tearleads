//! Container access: who may reach a container, under which key, and how an
//! event changes that.
//!
//! This is `keying/containerAccess` of `@tearleads/crypto`:
//!
//! - [`ContainerAccessEventBody::normalize`] reads what an event says it does.
//! - [`ContainerAccessManifestState::normalize`] reads a container's state,
//!   and [`ContainerAccessManifestState::derive`] the hashes its access
//!   manifest commits to.
//! - [`verify_container_access_manifest`] reads an event's body, derives the
//!   state the event leaves its container in, and holds the manifest of that
//!   state to its expected hash, in one pass.
//! - [`verify_container_delete_event`] holds the terminal event of a container to
//!   the path that makes its signer an admin.
//! - [`ContainerPath`] is the verified manifests from a root down to a
//!   container; [`assert_container_path_integrity`],
//!   [`require_container_path_user_access`], and
//!   [`resolve_container_path_user_access_level`] say what such a path
//!   grants a user.
//!
//! What other verifiers accepted reaches these functions as evidence
//! `@tearleads/crypto` wrote, read as the JavaScript values it held, so that
//! each is compared as the TypeScript compared it. Two answers are not the
//! core's yet and cross with that evidence: whether a user is a member of a
//! principal a container cites (principal policies), and an organization's
//! metadata slot.

mod body;
mod change;
mod delete;
mod edge;
mod grant;
pub(super) mod js;
mod key;
mod path;
mod rotation;
mod state;
pub(in crate::keying) mod terminal;
mod transition;
mod verify;
pub(crate) mod wire;

#[cfg(test)]
mod tests;

pub(super) use self::grant::sort_unique;

pub use self::body::{ContainerAccessEventBody, CreateBody, GrantBody};
pub use self::change::MAX_CONTAINER_RECITATION_EPOCH;
pub use self::delete::{ContainerDeleteAccessEventBody, verify_container_delete_event};
pub use self::edge::{ParentEdgeStanding, ParentHistoryPart, verify_container_parent_edge};
pub use self::grant::{
    ContainerDirectGrant, assert_heads_match_direct_grants, container_access_level_rank,
    container_direct_grant_root, direct_grant_root, normalize_container_direct_grants,
    normalize_container_grant_principal_head, normalize_container_grant_principal_heads,
};
pub use self::key::{
    ContainerAccessKeyState, container_kek_wrapping_public_key,
    normalize_container_kek_wrapping_public_key,
};
pub use self::path::{
    ContainerPath, ContainerPathAccess, ContainerPathEntry, assert_container_path_integrity,
    container_access_level_value_rank, container_path_access, container_path_entry_access_levels,
    require_container_path_last, require_container_path_user_access,
    resolve_container_path_user_access_level,
};
pub use self::rotation::{MoveBody, ReciteBody, RekeyBody, RevokeBody};
pub use self::state::{ContainerAccessManifestState, DerivedContainerAccessManifest};
pub use self::transition::EventEvidence;
pub use self::verify::{
    ContainerAccessManifestInput, VerifiedContainerAccessManifest, verify_container_access_manifest,
};
