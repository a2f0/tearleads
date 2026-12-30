//! Blocking runners for resumable sync step machines over [`SyncHttpClient`].

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, HttpRequest, HttpResponse, PortError,
    ReciteCandidateSnapshot, RngPort, StoragePort,
};

use crate::blobs::{BlobByteSource, BlobError, BlobStorePort};

use super::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress};
use crate::sync::SyncError;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::transport::http::SyncHttpClient;

/// Tape-backed descendant-recitation candidate snapshot store bridged from [`HttpPort`].
pub(in crate::sync) trait ReciteSnapshotTape {
    fn replay_recite_snapshot(&mut self) -> Option<ReciteCandidateSnapshot>;
    fn record_recite_snapshot(&mut self, snapshot: ReciteCandidateSnapshot);
}

struct HttpTapeRef<'a, H: HttpPort + ?Sized>(&'a mut H);
impl<H: HttpPort + ?Sized> ReciteSnapshotTape for HttpTapeRef<'_, H> {
    fn replay_recite_snapshot(&mut self) -> Option<ReciteCandidateSnapshot> {
        self.0.replay_recite_snapshot()
    }

    fn record_recite_snapshot(&mut self, snapshot: ReciteCandidateSnapshot) {
        self.0.record_recite_snapshot(snapshot);
    }
}

type BlockingPorts<S, C, R> = ConcreteStepPorts<S, C, R>;
type StepAdvance<'a, S, C, R> = dyn FnMut(
        &mut StepRuntimeDeps<'_, BlockingPorts<S, C, R>>,
        Option<Result<HttpResponse, PortError>>,
        &mut dyn ReciteSnapshotTape,
    ) -> Result<Option<HttpRequest>, SyncError>
    + 'a;

struct BlobStoreRef<'a, B: BlobStorePort + ?Sized>(&'a mut B);
impl<B: BlobStorePort + ?Sized> BlobStorePort for BlobStoreRef<'_, B> {
    fn read_blob(&mut self, key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        self.0.read_blob(key)
    }
    fn write_blob(&mut self, key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.0.write_blob(key, bytes)
    }
    fn delete_blob(&mut self, key: &str) -> Result<(), BlobError> {
        self.0.delete_blob(key)
    }
    fn open_byte_source(
        &mut self,
        key: &str,
    ) -> Result<Option<Box<dyn BlobByteSource>>, BlobError> {
        self.0.open_byte_source(key)
    }
    fn write_byte_source(&mut self, key: &str, src: &dyn BlobByteSource) -> Result<(), BlobError> {
        self.0.write_byte_source(key, src)
    }
}

/// Drives any resumable sync step machine synchronously over a blocking
/// [`SyncHttpClient`] without a local blob store.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn run_step_machine_blocking<T, S, H, C, K, R, F>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    now_iso: &str,
    mut advance: F,
) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    F: FnMut(
        &mut StepRuntimeDeps<'_, BlockingPorts<S, C, R>>,
        Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<T>, SyncError>,
{
    run_step_machine_blocking_with_recite_tape(
        exec,
        storage,
        client,
        crypto,
        rng,
        held_citations,
        now_iso,
        |deps, incoming, _| advance(deps, incoming),
    )
}

/// Drives any resumable sync step machine synchronously over [`SyncHttpClient`],
/// also exposing the port's [`ReciteSnapshotTape`] for tape-replay stability.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn run_step_machine_blocking_with_recite_tape<T, S, H, C, K, R, F>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    now_iso: &str,
    advance: F,
) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    F: FnMut(
        &mut StepRuntimeDeps<'_, BlockingPorts<S, C, R>>,
        Option<Result<HttpResponse, PortError>>,
        &mut dyn ReciteSnapshotTape,
    ) -> Result<SyncStepProgress<T>, SyncError>,
{
    run_step_machine_inner(
        exec,
        storage,
        None,
        client,
        crypto,
        rng,
        held_citations,
        now_iso,
        advance,
    )
}

/// Drives any resumable sync step machine synchronously over a blocking
/// [`SyncHttpClient`] with an attached [`BlobStorePort`].
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn run_step_machine_blocking_with_blobs<T, S, H, B, C, K, R, F>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    blob_store: &mut B,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    now_iso: &str,
    mut advance: F,
) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    F: FnMut(
        &mut StepRuntimeDeps<'_, BlockingPorts<S, C, R>>,
        Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<T>, SyncError>,
{
    let mut blob_ref = BlobStoreRef(blob_store);
    run_step_machine_inner(
        exec,
        storage,
        Some(&mut blob_ref as &mut dyn BlobStorePort),
        client,
        crypto,
        rng,
        held_citations,
        now_iso,
        |deps, incoming, _| advance(deps, incoming),
    )
}

#[allow(clippy::too_many_arguments)]
fn run_step_machine_inner<T, S, H, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    blob_store: Option<&mut dyn BlobStorePort>,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    now_iso: &str,
    mut advance: impl FnMut(
        &mut StepRuntimeDeps<'_, BlockingPorts<S, C, R>>,
        Option<Result<HttpResponse, PortError>>,
        &mut dyn ReciteSnapshotTape,
    ) -> Result<SyncStepProgress<T>, SyncError>,
) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut output: Option<T> = None;
    run_step_machine_loop(
        exec,
        storage,
        blob_store,
        client,
        crypto,
        rng,
        held_citations,
        now_iso,
        &mut |deps, incoming, recite_tape| match advance(deps, incoming, recite_tape)? {
            SyncStepProgress::NeedHttp(req) => Ok(Some(req)),
            SyncStepProgress::Done(val) => {
                output = Some(val);
                Ok(None)
            }
        },
    )?;
    output.ok_or_else(|| SyncError::protocol("step machine exited without output"))
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
fn run_step_machine_loop<S, H, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    mut blob_store: Option<&mut dyn BlobStorePort>,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    now_iso: &str,
    step: &mut StepAdvance<'_, S, C, R>,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let bearer_token = client.session().map(|s| s.token.clone());
    let mut incoming: Option<Result<HttpResponse, PortError>> = None;
    loop {
        let step_now_iso = if incoming.is_some() {
            client.answered_now_iso(now_iso)
        } else {
            std::borrow::Cow::Borrowed(now_iso)
        };
        let env = StepHttpEnv {
            api_origin: &api_origin,
            bearer_token: bearer_token.as_deref(),
            now_ms: client.answered_at_ms(),
            now_iso: step_now_iso.as_ref(),
        };
        let next = {
            let mut blob_ref = blob_store.as_deref_mut().map(BlobStoreRef);
            let prev_tape = exec.swap_transparency_tape(client.http_mut().take_transparency_tape());
            let step_res = {
                let mut deps = StepRuntimeDeps::<BlockingPorts<S, C, R>> {
                    exec,
                    storage,
                    blob_store: blob_ref.as_mut().map(|b| b as &mut dyn BlobStorePort),
                    crypto,
                    rng,
                    held_citations,
                    editing_sessions: None,
                    env,
                };
                let mut tape_ref = HttpTapeRef(client.http_mut());
                step(&mut deps, incoming.take(), &mut tape_ref)
            };
            if let Some(updated_tape) = exec.swap_transparency_tape(prev_tape) {
                client.http_mut().restore_transparency_tape(updated_tape);
            }
            step_res?
        };
        match next {
            Some(request) => {
                let res = crate::transparency::with_storage_dyn(storage, |s| {
                    client.send_step_http_with_transparency(s, request, now_iso)
                })?;
                exec.merge_transparency_coords(client.transparency_coords());
                incoming = Some(res);
            }
            None => return Ok(()),
        }
    }
}
