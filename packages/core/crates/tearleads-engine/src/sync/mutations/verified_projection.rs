//! Zero-cost verified container writer-projection wrapper enforcing
//! [`ContainerMutationContext::accept`] / [`accept_container_projection`] or
//! local mutation authoring before downstream planning and unread-people checks.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;

use super::super::executor::SignedAccessSideEffects;
use super::super::step_projection_checkpoints::accept_container_projection;
use super::super::{SyncError, WriterKeyMap};
use super::author::{ContainerMutationAuthor, GroupPrincipalPolicyRef};
use super::carried_rekey_parse::{
    ancestor_projection, check_served_descendant_identity, outdated_folder_above,
    path_container_ids, read_leaf_kek_epoch, rebase_container_writer_projection,
};
use super::plan_rekey::{ContainerRotationPlan, speculative_projection_from_rotation_plan};
use super::projection_verify::ContainerProjectionWire;
use super::wire_types::ContainerMutationPlanHead;
use super::workflows::ContainerMutationContext;

/// Container writer projection that has passed [`ContainerMutationContext::accept`] /
/// [`accept_container_projection`] or was freshly authored by local rekey/share
/// planning or ancestor rebasing.
#[derive(Debug, Clone)]
#[repr(transparent)]
pub struct VerifiedWriterProjection(Value);

impl VerifiedWriterProjection {
    /// Verifies `raw` against `ctx` and wraps it as a [`VerifiedWriterProjection`].
    ///
    /// # Errors
    /// Returns [`SyncError`] if projection verification fails.
    pub fn accept<S: StoragePort + ?Sized>(
        storage: &mut S,
        ctx: &ContainerMutationContext<'_>,
        raw: Value,
    ) -> Result<Self, SyncError> {
        ctx.accept(storage, ContainerProjectionWire::from_wire(&raw))?;
        Ok(Self(raw))
    }

    /// Verifies `raw` via [`accept_container_projection`] and returns the verified
    /// projection alongside any signed-access side effects.
    ///
    /// # Errors
    /// Returns [`SyncError`] if projection verification fails.
    pub fn accept_with_side_effects<S: StoragePort + ?Sized>(
        storage: &mut S,
        raw: Value,
        author: &ContainerMutationAuthor,
        signers: &WriterKeyMap,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
        now_iso: &str,
    ) -> Result<(Self, SignedAccessSideEffects), SyncError> {
        let side_effects = accept_container_projection(
            storage,
            crate::sync::ServedProjectionRef::from_wire(&raw),
            author,
            signers,
            group_policies,
            now_iso,
        )?;
        Ok((Self(raw), side_effects))
    }

    /// Wraps the locally authored writer projection produced by a [`ContainerRotationPlan`].
    #[must_use]
    pub fn from_rotation_plan(plan: &ContainerRotationPlan) -> Self {
        Self(plan.writer_projection.clone())
    }

    /// Builds the locally authored speculative writer projection after applying a
    /// non-rotating share mutation (`head`) on top of `self`, preserving the leaf
    /// KEK epoch metadata and previous keyring.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `self` lacks leaf KEK metadata or the
    /// speculative projection cannot be constructed.
    pub fn with_share_applied(&self, head: &ContainerMutationPlanHead) -> Result<Self, SyncError> {
        let (key_epoch, key_epoch_id) = read_leaf_kek_epoch(&self.0)?;
        let mut spec = speculative_projection_from_rotation_plan(
            ContainerProjectionWire::from_wire(&self.0),
            head,
            key_epoch,
            key_epoch_id,
            None,
        )?;
        if let Some(prev_kr) = &head.previous_keyring
            && let Some(leaf_kek) = spec
                .get_mut("containerKeks")
                .and_then(Value::as_array_mut)
                .and_then(|arr| arr.last_mut())
                .and_then(Value::as_object_mut)
        {
            let _ = leaf_kek.insert("keyring".to_owned(), prev_kr.clone());
        }
        Ok(Self(spec))
    }

    /// Rebases `self` strictly below the deepest matching locally authored ancestor in
    /// `authored_paths`, returning `None` if `self` does not sit strictly below any of them.
    #[must_use]
    pub fn try_rebased_on(&self, authored_paths: &[Self]) -> Option<Self> {
        let mut deepest = 0_usize;
        let mut winner: Option<Value> = None;
        for path in authored_paths {
            let depth = path.path_depth();
            if winner.as_ref().is_none_or(|_| depth > deepest)
                && let Some(next) = rebase_container_writer_projection(&self.0, path.as_value())
            {
                deepest = depth;
                winner = Some(next);
            }
        }
        winner.map(Self)
    }

    /// Rebases `self` on the deepest matching locally authored ancestor in `authored_paths`,
    /// or returns a clone of `self` when none is a strict ancestor.
    #[must_use]
    pub fn rebased_on(&self, authored_paths: &[Self]) -> Self {
        self.try_rebased_on(authored_paths)
            .unwrap_or_else(|| self.clone())
    }

    /// Verifies that `self` names `container_id` inside `organization_id` and rebases
    /// it strictly below the deepest matching ancestor in `speculative_paths`.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if identity, organization, or strict ancestry disagrees.
    pub fn place_descendant(
        &self,
        container_id: &str,
        organization_id: &str,
        speculative_paths: &[Self],
    ) -> Result<Self, SyncError> {
        check_served_descendant_identity(&self.0, container_id, organization_id)?;
        self.try_rebased_on(speculative_paths).ok_or_else(|| {
            SyncError::Protocol(format!(
                "required descendant {container_id} does not sit below the rotated container"
            ))
        })
    }

    /// Collects the ordered root-to-leaf container ID paths for each projection in `paths`.
    #[must_use]
    pub fn collect_path_ids(paths: &[Self]) -> Vec<Vec<String>> {
        paths.iter().map(Self::path_container_ids).collect()
    }

    /// Returns the verified ancestor projection at `index` on `self`'s path, if in bounds.
    #[must_use]
    pub fn ancestor_at(&self, index: usize) -> Option<Self> {
        ancestor_projection(&self.0, index).map(Self)
    }

    /// Returns the topmost outdated ancestor projection above `self`, if any.
    #[must_use]
    pub fn outdated_above(&self) -> Option<Self> {
        outdated_folder_above(&self.0).map(Self)
    }

    /// Container IDs along `self`'s verified path from root to leaf.
    #[must_use]
    pub fn path_container_ids(&self) -> Vec<String> {
        path_container_ids(&self.0)
    }

    /// Borrows the verified projection JSON.
    #[must_use]
    pub const fn as_value(&self) -> &Value {
        &self.0
    }

    /// Borrows the verified projection as a typed [`ContainerProjectionWire`].
    #[must_use]
    pub const fn as_wire(&self) -> ContainerProjectionWire<'_> {
        ContainerProjectionWire::from_wire(&self.0)
    }

    /// Consumes this wrapper and returns the underlying verified projection JSON.
    #[must_use]
    pub fn into_value(self) -> Value {
        self.0
    }

    /// Number of levels in the container's path from root to leaf.
    #[must_use]
    pub fn path_depth(&self) -> usize {
        self.0
            .get("path")
            .and_then(Value::as_array)
            .map_or(0, Vec::len)
    }

    #[cfg(test)]
    pub(crate) const fn from_test_value(value: Value) -> Self {
        Self(value)
    }
}
