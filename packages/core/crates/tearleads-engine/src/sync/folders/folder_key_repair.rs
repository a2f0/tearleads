//! Renews the outdated keys on a folder's path before something new is
//! encrypted for that folder.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::mutations::ContainerProjectionWire;
use crate::sync::mutations::stale_levels::StaleLevels;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;
use crate::sync::steps::step_http::run_step_machine_blocking_with_recite_tape;
use crate::sync::trust::parse::trust_projection_parse::VerifiedPaths;
use crate::sync::trust::people_with_newer_keys::MAX_WORKFLOW_HTTP_STEPS;

impl<S, H, K, C, R> MutationPorts<'_, '_, S, H, K, C, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// The verified `projection` of a folder with all keys on its path current.
    /// Sends nothing if they are. Nobody gets a new key whose devices are not the ones
    /// that the folders name.
    ///
    /// # Errors
    /// Returns [`SyncError::ContainerKekRepairInaccessible`] if this user may not
    /// renew one of them, or the error of the repair.
    pub(in crate::sync) fn folder_for_wrapping(
        &mut self,
        projection: Value,
        now_iso: &str,
    ) -> Result<Value, SyncError> {
        let now_ms = self.client.answered_at_ms();
        let proj_ref = VerifiedContainerProjectionRef::from_verified(&projection);
        let people =
            self.exec
                .people_to_read(self.storage, VerifiedPaths::Folder(proj_ref), now_ms)?;
        match StaleLevels::of(
            self.storage,
            ContainerProjectionWire::from_wire(&projection),
            self.exec.group_policies(),
        ) {
            Ok(stale)
                if people.is_empty()
                    && stale.container_ids.is_empty()
                    && self.exec.folder_keys_owed_to_people(proj_ref).is_empty() =>
            {
                return Ok(projection);
            }
            Ok(_) | Err(SyncError::RecipientBehind(_)) => {}
            Err(err) => return Err(err),
        }
        let container_id = req_field(&projection, "containerId", "folder projection")?.to_owned();
        let step = RepairDocumentAncestorsStep::of_folder(container_id.clone(), projection);
        let repaired = self.run_repair(step, now_iso)?;
        self.exec
            .insert_verified_container_projection(container_id, repaired.clone());
        Ok(repaired)
    }

    /// Renews what `step` is for, and returns that. What only other people need can wait.
    ///
    /// # Errors
    /// Returns the error of the repair.
    pub(in crate::sync) fn run_repair(
        &mut self,
        mut step: RepairDocumentAncestorsStep,
        now_iso: &str,
    ) -> Result<Value, SyncError> {
        step.keys_can_wait = true;
        self.run_repair_step(&mut step, now_iso)
    }

    /// Runs `step` with what this write has left for keys. One write may need several repairs.
    pub(super) fn run_repair_step(
        &mut self,
        step: &mut RepairDocumentAncestorsStep,
        now_iso: &str,
    ) -> Result<Value, SyncError> {
        let mut warmed_users = StringSet::new();
        step.spent = self.client.spent_on_keys;
        if let Some(remaining) = self.client.remaining_step_budget() {
            let tape_used = MAX_WORKFLOW_HTTP_STEPS.saturating_sub(remaining);
            step.spent = step.spent.with_at_least_requests(tape_used);
        }
        let mut lane_ports = crate::sync::transport::lane_ports::SyncLanePorts::new(
            self.storage,
            self.client,
            self.crypto,
            self.rng,
            self.held,
        );
        let repaired = run_step_machine_blocking_with_recite_tape(
            self.exec,
            &mut lane_ports,
            now_iso,
            |deps, incoming, recite_tape| {
                step.step_with_recite_tape(deps, incoming, &mut warmed_users, Some(recite_tape))
            },
        );
        self.client.spent_on_keys = step.spent;
        repaired
    }
}
