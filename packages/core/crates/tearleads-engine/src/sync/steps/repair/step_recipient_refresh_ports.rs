//! Blocking retry and refresh methods for [`crate::sync::steps::repair::step_recipient_refresh::MutationPorts`].

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::sync::SyncError;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_container_projections_batch,
};
use crate::sync::steps::repair::step_recipient_refresh::{
    OutdatedRecipients, RecipientReads, RecipientRefreshStep,
};
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::trust::recipient_checkpoints::Recipient;

/// The ports that a blocking operation is planned and sent with.
#[allow(missing_debug_implementations)]
pub struct MutationPorts<
    'p,
    'c,
    S: ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: ?Sized,
    R: ?Sized,
> {
    /// Executor that holds the recipients.
    pub exec: &'p mut DefaultSyncLaneExecutor,
    /// Local database.
    pub storage: &'p mut S,
    /// API client.
    pub client: &'p mut SyncHttpClient<'c, H, K>,
    /// Bulk crypto.
    pub crypto: &'p C,
    /// Randomness.
    pub rng: &'p mut R,
    /// Bundles held for citation.
    pub held: &'p mut HeldProjectionCitations,
}

impl<S, H, K, C, R> MutationPorts<'_, '_, S, H, K, C, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// Runs `attempt`. If it fails because a recipient is out of date, or a folder is
    /// not verified yet, reads that one and runs it again.
    ///
    /// # Errors
    /// Returns the error of the last attempt, or of the read. A server that still
    /// serves the older state is refused there, as for every other read.
    pub fn retry_with_current<T>(
        &mut self,
        now_iso: &str,
        attempt: impl FnMut(&mut Self) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        let org = self.exec.author().organization_id.clone();
        self.retry_with_current_in(Some(&org), now_iso, attempt)
    }

    /// Like [`Self::retry_with_current`], scoping user identity/device-chain
    /// refreshes to `organization_id`.
    ///
    /// # Errors
    /// As for [`Self::retry_with_current`].
    pub fn retry_with_current_in<T>(
        &mut self,
        organization_id: Option<&str>,
        now_iso: &str,
        mut attempt: impl FnMut(&mut Self) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        let mut reads = RecipientReads::default();
        loop {
            let err = match attempt(self) {
                Ok(done) => return Ok(done),
                Err(err) => err,
            };
            if !self.refresh_named_by_in(organization_id, &err, &mut reads, now_iso)? {
                return Err(err);
            }
        }
    }

    /// Reads whoever `err` says is out of date or not verified yet, as far as `reads`
    /// allows, scoping user identity/device-chain refreshes to `organization_id`.
    /// Returns whether there were any.
    ///
    /// # Errors
    /// Returns the error of the read.
    #[inline(never)]
    pub fn refresh_named_by_in(
        &mut self,
        organization_id: Option<&str>,
        err: &SyncError,
        reads: &mut RecipientReads,
        now_iso: &str,
    ) -> Result<bool, SyncError> {
        if let SyncError::RecipientBehind(folder @ Recipient::Folder(id)) = err {
            return Ok(reads.allow(folder) && self.verify_folder(id, now_iso)?);
        }
        let outdated =
            OutdatedRecipients::named_by(self.storage, organization_id, err, self.exec, reads)?;
        self.read_again(outdated, now_iso)
    }

    /// Reads a folder with everything that a sync pass reads for one, so that this
    /// device has a checkpoint of it.
    fn verify_folder(&mut self, id: &str, now_iso: &str) -> Result<bool, SyncError> {
        fetch_and_verify_container_projection(
            self.exec,
            self.storage,
            self.client,
            self.held,
            id,
            now_iso,
        )
        .map(|_| true)
    }

    /// Reads `outdated` again. Returns whether there were any.
    ///
    /// # Errors
    /// Returns the error of the read.
    pub(in crate::sync) fn read_again(
        &mut self,
        outdated: OutdatedRecipients,
        now_iso: &str,
    ) -> Result<bool, SyncError> {
        if outdated.is_empty() {
            return Ok(false);
        }
        if !outdated.folders.is_empty() {
            // Reads all folders in one batched query and stores unknown signers only once verified.
            fetch_and_verify_container_projections_batch(
                self.exec,
                self.storage,
                self.client,
                self.held,
                &outdated.folders,
                now_iso,
            )?;
        }
        if outdated.users.is_empty() && outdated.groups.is_empty() {
            return Ok(true);
        }
        let mut step = RecipientRefreshStep::new(outdated);
        let mut lane_ports = crate::sync::transport::lane_ports::SyncLanePorts::new(
            self.storage,
            self.client,
            self.crypto,
            self.rng,
            self.held,
        );
        run_step_machine_blocking(self.exec, &mut lane_ports, now_iso, |deps, incoming| {
            step.step(deps, incoming)
        })?;
        Ok(true)
    }
}

impl<'p, 'c, S: ?Sized, H: HttpPort + ?Sized, K: ClockPort + ?Sized, C: ?Sized, R: ?Sized>
    MutationPorts<'p, 'c, S, H, K, C, R>
{
    /// Bundles borrowed executor, storage, HTTP, crypto, RNG, and citation ports.
    #[inline]
    pub const fn new(
        exec: &'p mut DefaultSyncLaneExecutor,
        storage: &'p mut S,
        client: &'p mut SyncHttpClient<'c, H, K>,
        crypto: &'p C,
        rng: &'p mut R,
        held: &'p mut HeldProjectionCitations,
    ) -> Self {
        Self {
            exec,
            storage,
            client,
            crypto,
            rng,
            held,
        }
    }
}
