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
    ancestor_projection, outdated_folder_above, path_container_ids, place_served_descendant,
    rebase_on_deepest_verified, speculative_share_projection,
};
use super::plan_rekey::ContainerRotationPlan;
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
        ctx.accept(storage, &raw)?;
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
        let side_effects =
            accept_container_projection(storage, &raw, author, signers, group_policies, now_iso)?;
        Ok((Self(raw), side_effects))
    }

    /// Wraps the locally authored writer projection produced by a [`ContainerRotationPlan`].
    #[must_use]
    pub fn from_rotation_plan(plan: &ContainerRotationPlan) -> Self {
        Self(plan.writer_projection.clone())
    }

    /// Builds the locally authored speculative writer projection after applying a
    /// non-rotating share mutation (`head`) on top of `self`.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `self` lacks leaf KEK metadata or the
    /// speculative projection cannot be constructed.
    pub fn from_speculative_share(
        &self,
        head: &ContainerMutationPlanHead,
    ) -> Result<Self, SyncError> {
        speculative_share_projection(&self.0, head).map(Self)
    }

    /// Rebases `self` strictly below the deepest matching locally authored ancestor in
    /// `authored_paths`, returning `None` if `self` does not sit strictly below any of them.
    #[must_use]
    pub fn try_rebased_on(&self, authored_paths: &[Self]) -> Option<Self> {
        rebase_on_deepest_verified(&self.0, authored_paths).map(Self)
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
        place_served_descendant(&self.0, container_id, organization_id, speculative_paths).map(Self)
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

    /// Consumes the wrapper and returns the inner projection JSON.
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
