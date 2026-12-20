//! Renews the outdated keys on a folder's path before something new is
//! encrypted for that folder.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use super::super::SyncError;
use super::super::document_stale_heal_support::req_field;
use super::super::mutations::{first_stale_kek_level_id, projection_for_wrapping};
use super::super::step_recipient_refresh::MutationPorts;

impl<S, H, K, C, R> MutationPorts<'_, '_, S, H, K, C, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// The verified `projection` of a folder with all keys on its path current.
    /// Sends nothing if they are.
    ///
    /// # Errors
    /// Returns [`SyncError::ContainerKekRepairInaccessible`] if this user may not
    /// renew one of them, or the error of the repair.
    pub(in crate::sync) fn folder_for_wrapping(
        &mut self,
        projection: Value,
        now_iso: &str,
    ) -> Result<Value, SyncError> {
        if first_stale_kek_level_id(&projection).is_none() {
            return Ok(projection);
        }
        let container_id = req_field(&projection, "containerId", "folder projection")?.to_owned();
        let organization_id = req_field(&projection, "organizationId", "folder projection")?;
        let author = self.exec.author_for_organization(organization_id);
        let repaired = self.retry_with_current(now_iso, |ports| {
            let (ctx, known_keks) = ports
                .exec
                .split_mutation_context_with_author_mut(&author, now_iso);
            projection_for_wrapping(
                ports.storage,
                ports.client,
                ports.crypto,
                ports.rng,
                ports.held,
                &container_id,
                projection.clone(),
                &ctx,
                known_keks,
            )
        })?;
        self.exec
            .insert_verified_container_projection(container_id, repaired.clone());
        Ok(repaired)
    }
}
