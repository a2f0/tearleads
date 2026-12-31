//! Explicit wire-JSON parsing boundary for trust projection views, member
//! identity extraction, folder key-currency inspection, and signature-witnessed
//! projection handles in `sync/trust/`.

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::container::grants::container_access_level_rank;
use tearleads_core::keying::enums::ContainerAccessLevel;

use crate::sync::SyncError;
use crate::sync::crawl::container_path_access::{
    VerifiedContainerPathSlice, container_path_allows_write,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::mutations::stale_document_folders::linked_paths;
use crate::sync::mutations::stale_levels::{container_id, path_states};
use crate::sync::runner::executor::projection_org_id;
use crate::sync::runner::executor_authz::extract_verified_container_path_json;
use crate::sync::steps::repair::step_repair_parse::{
    ContainerProjectionRef, VerifiedContainerProjectionRef,
};

/// The state of `user_id`'s devices that the folder of `projection` names. A verified
/// folder names one for everybody it is shared with directly.
pub(in crate::sync) fn named_devices<'p>(projection: &'p Value, user_id: &str) -> Option<&'p str> {
    let folder = projection.get("path")?.as_array()?.last()?;
    let heads = folder
        .pointer("/state/referencedUserDeviceHeads")?
        .as_array()?;
    let is_theirs = |head: &&Value| head.get("userId").and_then(Value::as_str) == Some(user_id);
    let head = heads.iter().find(is_theirs)?;
    head.get("userDeviceStateHash")?.as_str()
}

/// What a policy's signed `projection` names as each member's identity, by user ID.
pub(crate) fn extract_member_identities(projection: Option<&Value>) -> StringMap<String> {
    let members = projection.and_then(Value::as_array).into_iter().flatten();
    let named = members.filter_map(|member| {
        let text = |field: &str| member.get(field)?.as_str().map(str::to_owned);
        Some((text("userId")?, text("identityBundleFingerprint")?))
    });
    StringMap::from_pairs(named)
}

/// Borrowed view over one folder state JSON object (typically a verified folder
/// path state) used for direct-grant and referenced user-key checks.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct FolderStateRef<'a>(&'a Value);

impl<'a> FolderStateRef<'a> {
    /// Wraps a folder `state` JSON object.
    #[must_use]
    pub(in crate::sync) const fn from_state(state: &'a Value) -> Self {
        Self(state)
    }

    /// Returns the folder's `containerId` field, if present as a string.
    #[inline]
    #[must_use]
    pub(in crate::sync) fn container_id(self) -> Option<&'a str> {
        container_id(self.0)
    }

    /// Invokes `visit` for each `(user_id, user_key_epoch)` pair referenced by
    /// this folder state, stopping early if `visit` returns `false`.
    #[inline]
    pub(in crate::sync) fn for_each_named_key(self, mut visit: impl FnMut(&'a str, u64) -> bool) {
        let Some(heads) = self
            .0
            .get("referencedUserDeviceHeads")
            .and_then(Value::as_array)
        else {
            return;
        };
        for head in heads {
            let (Some(user_id), Some(epoch)) = (
                head.get("userId").and_then(Value::as_str),
                head.get("userKeyEpoch").and_then(Value::as_u64),
            ) else {
                continue;
            };
            if !visit(user_id, epoch) {
                break;
            }
        }
    }

    /// Whether `access_level` is strictly lower than `user_id`'s direct grant in
    /// this folder state.
    #[must_use]
    pub(in crate::sync) fn lowers_access(self, user_id: &str, access_level: &str) -> bool {
        let rank =
            |level| ContainerAccessLevel::parse(level).map_or(0, container_access_level_rank);
        let Some(grants) = self.0.get("directGrants").and_then(Value::as_array) else {
            return false;
        };
        let target_rank = rank(access_level);
        for grant in grants {
            if grant.get("subjectType").and_then(Value::as_str) == Some("user")
                && grant.get("subjectId").and_then(Value::as_str) == Some(user_id)
                && rank(
                    grant
                        .get("accessLevel")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                ) > target_rank
            {
                return true;
            }
        }
        false
    }
}

/// Verified folder path source accepted by [`crate::sync::trust::people_with_newer_keys`]:
/// either one verified folder projection or all linked folders of a verified document.
#[derive(Clone, Copy)]
pub(in crate::sync) enum VerifiedPaths<'a> {
    Folder(VerifiedContainerProjectionRef<'a>),
    Document(VerifiedDocumentHeadRef<'a>),
}

impl<'a> VerifiedPaths<'a> {
    /// Invokes `visit` for every verified container path in this source.
    #[inline]
    pub(in crate::sync) fn try_for_each(
        self,
        mut visit: impl FnMut(VerifiedContainerProjectionRef<'a>) -> Result<(), SyncError>,
    ) -> Result<(), SyncError> {
        match self {
            Self::Folder(path) => visit(path),
            Self::Document(doc) => {
                for path in linked_paths(doc.as_projection()) {
                    visit(VerifiedContainerProjectionRef::from_verified(path))?;
                }
                Ok(())
            }
        }
    }
}

/// Invokes `visit` for every folder state along a verified path, root first (`depth` starts at 1).
#[inline]
pub(in crate::sync) fn for_each_verified_path_state<'a>(
    path: VerifiedContainerProjectionRef<'a>,
    mut visit: impl FnMut(FolderStateRef<'a>, usize),
) {
    for (idx, state) in path_states(path.as_value()).enumerate() {
        visit(FolderStateRef(state), idx + 1);
    }
}

/// Collects every distinct user ID other than `own_id` named on a verified path.
pub(in crate::sync) fn path_other_users<'a>(
    path: VerifiedContainerProjectionRef<'a>,
    own_id: &str,
) -> Vec<&'a str> {
    let mut others = Vec::new();
    for state in path_states(path.as_value()) {
        FolderStateRef(state).for_each_named_key(|user_id, _| {
            if user_id != own_id {
                others.push(user_id);
            }
            true
        });
    }
    others
}

/// Returns the leaf `containerId` of a verified container projection path, if present.
#[inline]
#[must_use]
pub(in crate::sync) fn verified_path_leaf_id(
    path: VerifiedContainerProjectionRef<'_>,
) -> Option<&str> {
    path_states(path.as_value()).last().and_then(container_id)
}

/// Returns the organization ID of a verified container projection path, if present.
#[inline]
#[must_use]
pub(in crate::sync) fn verified_path_org_id(
    path: VerifiedContainerProjectionRef<'_>,
) -> Option<&str> {
    projection_org_id(crate::sync::ServedProjectionRef::from_wire(path.as_value()))
}

/// Returns the leaf signed `organizationId` of a verified container projection path.
#[inline]
#[must_use]
pub(in crate::sync) fn verified_path_leaf_org_id(
    path: VerifiedContainerProjectionRef<'_>,
) -> Option<&str> {
    path_states(path.as_value())
        .last()
        .and_then(|state| state.get("organizationId")?.as_str())
}

/// Returns every `userDeviceStateHash` named for `user_id` along a verified folder `path`.
#[must_use]
pub(in crate::sync) fn named_states_on_path(
    path: VerifiedContainerProjectionRef<'_>,
    user_id: &str,
) -> Vec<String> {
    let mut states = Vec::new();
    for state in path_states(path.as_value()) {
        let Some(heads) = state
            .get("referencedUserDeviceHeads")
            .and_then(Value::as_array)
        else {
            continue;
        };
        for head in heads {
            if head.get("userId").and_then(Value::as_str) == Some(user_id)
                && let Some(hash) = head.get("userDeviceStateHash").and_then(Value::as_str)
            {
                states.push(hash.to_owned());
            }
        }
    }
    states
}

/// Whether `user_id` has write access at `depth` (1-indexed from root) along a
/// verified container projection `path`.
#[must_use]
pub(in crate::sync) fn verified_path_prefix_allows_write(
    path: VerifiedContainerProjectionRef<'_>,
    depth: usize,
    user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> bool {
    let levels = path.as_value().get("path").and_then(Value::as_array);
    let levels = levels.map_or(&[][..], Vec::as_slice);
    let above = levels.get(..depth).unwrap_or(levels);
    let wrapped = crate::json_obj! { "path": above };
    extract_verified_container_path_json(
        crate::sync::runner::parse::VerifiedPathProjectionRef::from_verified(&wrapped),
    )
    .and_then(|above| {
        let above = above.as_array().map_or(&[][..], Vec::as_slice);
        container_path_allows_write(
            VerifiedContainerPathSlice::from_verified(above),
            user_id,
            group_policies,
        )
    })
    .is_ok_and(|may| may)
}

/// Invokes `visit` for every verified linked container path of `document`.
#[inline]
pub(in crate::sync) fn for_each_document_linked_path<'a>(
    document: VerifiedDocumentHeadRef<'a>,
    mut visit: impl FnMut(VerifiedContainerProjectionRef<'a>),
) {
    for path in linked_paths(document.as_projection()) {
        visit(VerifiedContainerProjectionRef::from_verified(path));
    }
}

/// Borrowed wire JSON view over a pre-verification document writer projection.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct DocumentProjectionWire<'a>(&'a Value);

impl<'a> DocumentProjectionWire<'a> {
    /// Wraps a decoded document projection JSON object before signature verification.
    #[must_use]
    pub(in crate::sync) const fn from_wire(projection: &'a Value) -> Self {
        Self(projection)
    }

    /// Returns the underlying wire JSON for signature verification.
    #[must_use]
    pub(in crate::sync) const fn as_raw(self) -> &'a Value {
        self.0
    }
}

/// Borrowed handle to a container or document projection whose signatures have
/// been verified by [`Signatures`].
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct VerifiedSignedProjectionRef<'a>(&'a Value);

impl<'a> VerifiedSignedProjectionRef<'a> {
    /// Upgrades a pre-verification container projection using its verified [`Signatures`].
    ///
    /// Callers must pass the [`Signatures`] produced by verifying `projection` itself;
    /// the witness prevents calling authority checks before signature verification runs,
    /// without re-hashing `projection`.
    #[must_use]
    pub(in crate::sync) const fn from_container(
        projection: ContainerProjectionRef<'a>,
        _signatures: &Signatures,
    ) -> Self {
        Self(projection.as_raw())
    }

    /// Upgrades a pre-verification document projection using its verified [`Signatures`].
    ///
    /// Callers must pass the [`Signatures`] produced by verifying `projection` itself.
    #[must_use]
    pub(in crate::sync) const fn from_document(
        projection: DocumentProjectionWire<'a>,
        _signatures: &Signatures,
    ) -> Self {
        Self(projection.0)
    }

    /// Upgrades a served primary projection using the verified [`Signatures`] from
    /// its [`crate::sync::steps::policy::step_projection_codec::VerifiedServedBatch`].
    ///
    /// Callers must pass the [`Signatures`] verified for `projection` itself.
    #[must_use]
    pub(in crate::sync) const fn from_verified_served(
        projection: &'a Value,
        _signatures: &Signatures,
    ) -> Self {
        Self(projection)
    }

    /// Returns the underlying signature-verified projection JSON for downstream
    /// authority and checkpoint checks.
    #[must_use]
    pub(in crate::sync) const fn as_raw(self) -> &'a Value {
        self.0
    }
}

#[cfg(test)]
#[path = "trust_parse_tests.rs"]
mod tests;
