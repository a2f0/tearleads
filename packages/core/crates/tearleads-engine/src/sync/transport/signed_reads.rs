//! The two lanes that read the signed state behind a listing: folders that it names
//! again, and notes that it says have left a folder.

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, HttpResponse, PortError, RngPort, StoragePort,
    WebSocketPort,
};
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;

use crate::blobs::BlobStorePort;
use crate::sync::SyncError;
use crate::sync::crawl::container_restorations::{
    ContainerRestorationOutcome, ContainerRestorationStep,
};
use crate::sync::placements::held_placements::{HeldPlacementOutcome, HeldPlacementStep};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::transport::coordinator::SyncEngine;
use crate::sync::transport::coordinator_lanes::SyncLaneKind;
use crate::sync::transport::coordinator_types::{SyncEngineDeps, SyncLaneExecutor, SyncLanePorts};
use crate::sync::transport::http::SyncHttpClient;

impl<'a, 'c, S, H, C, K, R> SyncLanePorts<'a, 'c, S, H, C, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// Bundles borrowed I/O and verification ports for one lane pass.
    #[inline]
    pub fn new(
        storage: &'a mut S,
        client: &'a mut SyncHttpClient<'c, H, K>,
        crypto: &'a C,
        rng: &'a mut R,
        held_citations: &'a mut HeldProjectionCitations,
    ) -> Self {
        Self {
            storage,
            client,
            crypto,
            rng,
            held_citations,
        }
    }
}

/// One run of such a lane.
#[derive(Debug)]
pub enum SignedReadStep {
    /// Reads removed folders that a listing has named again.
    Folders(Box<ContainerRestorationStep>),
    /// Reads the heads of notes that a listing says have left a folder.
    Notes(Box<HeldPlacementStep>),
}

/// What a run did.
#[derive(Debug)]
pub enum SignedReadOutcome {
    /// About folders.
    Folders(ContainerRestorationOutcome),
    /// About notes.
    Notes(HeldPlacementOutcome),
}

impl SignedReadStep {
    /// The lane that the run belongs to.
    #[must_use]
    pub const fn lane(&self) -> SyncLaneKind {
        match self {
            Self::Folders(_) => SyncLaneKind::ContainerRestorations,
            Self::Notes(_) => SyncLaneKind::HeldPlacements,
        }
    }

    /// What was done so far, for a host whose run was cut short.
    pub fn take_outcome(&mut self) -> SignedReadOutcome {
        match self {
            Self::Folders(step) => SignedReadOutcome::Folders(step.take_outcome()),
            Self::Notes(step) => SignedReadOutcome::Notes(step.take_outcome()),
        }
    }

    /// Advances the reads to the next request.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the local database fails.
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<SignedReadOutcome>, SyncError> {
        Ok(match self {
            Self::Folders(step) => map_done(step.step(deps, incoming)?, SignedReadOutcome::Folders),
            Self::Notes(step) => map_done(step.step(deps, incoming)?, SignedReadOutcome::Notes),
        })
    }
}

fn map_done<T, U>(
    progress: SyncStepProgress<T>,
    to_outcome: impl FnOnce(T) -> U,
) -> SyncStepProgress<U> {
    match progress {
        SyncStepProgress::NeedHttp(request) => SyncStepProgress::NeedHttp(request),
        SyncStepProgress::Done(done) => SyncStepProgress::Done(to_outcome(done)),
    }
}

impl SignedReadOutcome {
    /// Whether something waits for its organization's sync to resume.
    #[must_use]
    pub const fn is_paused(&self) -> bool {
        match self {
            Self::Folders(done) => done.paused,
            Self::Notes(done) => done.paused,
        }
    }

    /// Why something has to be read again soon, if it has to.
    #[must_use]
    pub fn into_retry(self) -> Option<String> {
        match self {
            Self::Folders(done) => done.retry,
            Self::Notes(done) => done.retry,
        }
    }
}

impl SyncEngine {
    /// Runs one of the two lanes, and reports whether it need not be parked.
    pub(in crate::sync) fn execute_signed_read<S, H, W, B, C, K, R, E>(
        &mut self,
        lane: &SyncLaneKind,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        executor: &mut E,
        now_iso: &str,
    ) -> Result<bool, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
        E: SyncLaneExecutor<S, H, B, C, K, R> + ?Sized,
    {
        if !matches!(self.pause_read_state(), OrganizationSyncPauseRead::Read) {
            return Ok(false);
        }
        let paused = self.paused_organization_ids();
        let mut step = if matches!(lane, SyncLaneKind::HeldPlacements) {
            SignedReadStep::Notes(Box::new(HeldPlacementStep::new(paused)))
        } else {
            if !self.may_restore_containers(deps.clock.now_ms()) {
                return Ok(true);
            }
            let revision = Self::next_revalidation_revision(deps.rng)?;
            let step = ContainerRestorationStep::new(paused, revision);
            SignedReadStep::Folders(Box::new(step))
        };
        let mut client = self.http_client(deps.http, deps.clock)?;
        let read = executor.read_signed_state(
            crate::sync::transport::coordinator_types::SyncLanePorts {
                storage: deps.storage,
                client: &mut client,
                crypto: deps.crypto,
                rng: deps.rng,
                held_citations: self.held_citations_mut(),
            },
            &mut step,
            now_iso,
        );
        // What was shown before the run was cut short still owes its listings.
        let (outcome, cut_short) = match read {
            Ok(outcome) => (outcome, None),
            Err(err) => (step.take_outcome(), Some(err)),
        };
        match &outcome {
            SignedReadOutcome::Folders(done) => self.pass_on_restored_containers(deps, done),
            SignedReadOutcome::Notes(done) => {
                self.record_held_placements(done, deps.clock.now_ms());
            }
        }
        let is_paused = outcome.is_paused();
        match (cut_short, outcome.into_retry()) {
            (Some(err), _) => Err(err),
            (None, Some(why)) => Err(SyncError::ReadDeferred(why)),
            (None, None) => Ok(!is_paused),
        }
    }
}
