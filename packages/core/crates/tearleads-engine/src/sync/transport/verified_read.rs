//! Resumable verified reads: multi-request `GET` workflows that check what
//! they fetch and commit it once, without repeating earlier requests.
//!
//! A host that cannot block drives a [`VerifiedReadStep`] one response at a
//! time, and may run other work between steps. [`run_verified_read`] drives the
//! same step over a blocking client.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpHeader, HttpPort, StoragePort, TransparencyStepTape};
use tearleads_client::repos::RepoError;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::transport::http::SyncHttpClient;

/// Most times one read starts over because another operation moved the
/// checkpoint it read against.
pub const MAX_VERIFIED_READ_RESTARTS: u8 = 2;

/// What a [`VerifiedReadStep`] needs next.
#[derive(Debug)]
pub enum VerifiedReadProgress<T> {
    /// Response of an authenticated `GET` of this path and query.
    Get(String),
    /// Nothing: the read is verified and committed.
    Done(T),
}

/// Inputs to one [`VerifiedReadStep::step_with_tape`] call.
#[derive(Debug)]
pub struct VerifiedReadCall<'a> {
    /// API origin scoping trust-domain pins.
    pub api_origin: &'a str,
    /// Current RFC 3339 timestamp for freshness and persistence checks.
    pub now_iso: &'a str,
    /// Answer to the last requested path, or `None` on the first call.
    pub incoming: Option<Result<Value, SyncError>>,
    /// Optional tape-replay transparency snapshot log bridged from a tape
    /// [`HttpPort`].
    pub tape: Option<&'a mut TransparencyStepTape>,
}

/// One resumable verified read.
pub trait VerifiedReadStep {
    /// Verified result.
    type Output;

    /// Advances the read without a tape-replay transparency log.
    ///
    /// # Errors
    /// Returns [`SyncError`] on an HTTP failure the read cannot use, a refused
    /// response, or a storage failure.
    fn step<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        incoming: Option<Result<Value, SyncError>>,
    ) -> Result<VerifiedReadProgress<Self::Output>, SyncError> {
        self.step_with_tape(
            storage,
            VerifiedReadCall {
                api_origin,
                now_iso,
                incoming,
                tape: None,
            },
        )
    }

    /// Advances the read with an optional tape-replay transparency snapshot log
    /// bridged from a tape-driven [`HttpPort`]. Non-tape callers use [`Self::step`].
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP, verification, or storage failure.
    fn step_with_tape<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        call: VerifiedReadCall<'_>,
    ) -> Result<VerifiedReadProgress<Self::Output>, SyncError>;

    /// Extra protocol headers to send with the next `VerifiedReadProgress::Get`
    /// request (for example `X-Tearleads-Known-Checkpoints`).
    fn request_headers(&self) -> Vec<HttpHeader> {
        Vec::new()
    }

    /// Whether this step owns its own atomic SQLite savepoint boundary (for
    /// example via `enforce_transparency_proof_with_commit`, which must run
    /// outside an outer savepoint so security incidents and monotonic pins
    /// survive caller rollback).
    fn manages_own_savepoint(&self) -> bool {
        false
    }
}

/// Takes the response a step waited for.
///
/// # Errors
/// Returns the response's own error, or [`SyncError::Protocol`] if there is none.
pub fn take_read_response(incoming: Option<Result<Value, SyncError>>) -> Result<Value, SyncError> {
    incoming.unwrap_or_else(|| {
        Err(SyncError::protocol(
            "verified read resumed without a response",
        ))
    })
}

/// Drives `step` to completion over a blocking client.
///
/// # Errors
/// Returns the step's error.
pub fn run_verified_read<M, S, H, K>(
    step: &mut M,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    now_iso: &str,
) -> Result<M::Output, SyncError>
where
    M: VerifiedReadStep,
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut output: Option<M::Output> = None;
    run_verified_read_loop(
        storage,
        client,
        now_iso,
        &mut |tx, origin, step_now_iso, incoming, tape| match step.step_with_tape(
            tx,
            VerifiedReadCall {
                api_origin: origin,
                now_iso: step_now_iso,
                incoming,
                tape,
            },
        )? {
            VerifiedReadProgress::Get(path) => Ok(Some((path, step.request_headers()))),
            VerifiedReadProgress::Done(val) => {
                output = Some(val);
                Ok(None)
            }
        },
    )?;
    output.ok_or_else(|| SyncError::protocol("verified read exited without output"))
}

type VerifiedReadStepFn<'a, S> = dyn FnMut(
        &mut S,
        &str,
        &str,
        Option<Result<Value, SyncError>>,
        Option<&mut TransparencyStepTape>,
    ) -> Result<Option<(String, Vec<HttpHeader>)>, SyncError>
    + 'a;

#[inline(never)]
fn run_verified_read_loop<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    now_iso: &str,
    step: &mut VerifiedReadStepFn<'_, S>,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let api_origin = client.api_origin().to_owned();
    let mut incoming = None;
    loop {
        let step_now_iso = if incoming.is_some() {
            client.answered_now_iso(now_iso)
        } else {
            std::borrow::Cow::Borrowed(now_iso)
        };
        let mut tape = client.http_mut().take_transparency_tape();
        let next = step(
            storage,
            &api_origin,
            step_now_iso.as_ref(),
            incoming.take(),
            tape.as_mut(),
        );
        if let Some(updated) = tape {
            client.http_mut().restore_transparency_tape(updated);
        }
        match next? {
            Some((path, headers)) => {
                let has_gate_header = headers.iter().any(|h| {
                    h.name.eq_ignore_ascii_case(
                        crate::transparency::KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER,
                    )
                });
                incoming = Some(if has_gate_header {
                    client.get_json_with_headers(&path, true, &headers)
                } else {
                    client.get_json_verified(storage, &path, true)
                });
            }
            None => return Ok(()),
        }
    }
}

/// Whether `err` says the server's answer is older than a local checkpoint.
///
/// That is evidence against the server only if the checkpoint already held when
/// the request was sent. Another operation may have moved it since.
#[must_use]
pub const fn is_rollback_refusal(err: &SyncError) -> bool {
    match err {
        SyncError::Keying(refusal) => matches!(
            refusal.kind,
            KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback)
        ),
        SyncError::Repo(RepoError::RollbackDetected(_)) => true,
        _ => false,
    }
}

/// Runs `read`, and once more if its answer is older than a local checkpoint,
/// which another operation may have moved meanwhile. What still contradicts the
/// checkpoint is a refusal and not a storage error.
pub(crate) fn ask_again_if_older<T>(
    mut read: impl FnMut() -> Result<T, SyncError>,
) -> Result<T, SyncError> {
    let mut may_ask_again = true;
    loop {
        match read() {
            Err(err) if may_ask_again && is_rollback_refusal(&err) => may_ask_again = false,
            answer => return answer.map_err(as_contradiction),
        }
    }
}

/// What contradicts a local checkpoint, as a refusal of what the server said. An older answer
/// is only one if no other operation has moved the checkpoint meanwhile.
pub(crate) fn as_contradiction(err: SyncError) -> SyncError {
    let code = match &err {
        SyncError::Repo(RepoError::RollbackDetected(_)) => KeyingVerificationCode::Rollback,
        // Two lists that differ at one version cannot both be true.
        SyncError::Repo(RepoError::EquivocationDetected(_)) => KeyingVerificationCode::Equivocation,
        // It was verified for another organization before, which never changes.
        SyncError::Repo(RepoError::OwnershipMismatch(_)) => KeyingVerificationCode::Unauthorized,
        _ => return err,
    };
    SyncError::Keying(KeyingRefusal::verification(code, err.to_string()))
}

/// [`as_contradiction`] for what another operation cannot be the reason for: the server shows
/// a second history of what this device has verified, or no history at all.
pub(crate) fn as_certain_contradiction(err: SyncError) -> SyncError {
    match &err {
        SyncError::Repo(RepoError::EquivocationDetected(_)) => as_contradiction(err),
        SyncError::Repo(RepoError::RollbackDetected(rb)) if rb.candidate_version == 0 => {
            as_contradiction(err)
        }
        _ => err,
    }
}

/// Why an answer may be older than a checkpoint without the server being at fault.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RollbackExcuse {
    /// No checkpoint moved since the query was sent.
    None,
    /// Another operation moved one, so the query is worth sending again.
    Overtaken,
    /// The query was sent again already.
    Spent,
}

/// Tells an answer that another operation overtook from a real rollback, for a
/// step that shares its executor with operations running between its calls.
#[derive(Debug)]
pub(in crate::sync) struct RollbackCheck {
    /// Executor's trust epoch when the step last returned.
    seen_epoch: u64,
    excuse: RollbackExcuse,
}

impl RollbackCheck {
    pub(in crate::sync) const fn new() -> Self {
        Self {
            seen_epoch: 0,
            excuse: RollbackExcuse::None,
        }
    }

    /// Notes what other operations did since the step last returned.
    pub(in crate::sync) fn resume(&mut self, epoch: u64) {
        if epoch != self.seen_epoch && self.excuse == RollbackExcuse::None {
            self.excuse = RollbackExcuse::Overtaken;
        }
    }

    pub(in crate::sync) const fn pause(&mut self, epoch: u64) {
        self.seen_epoch = epoch;
    }

    /// Starts to judge an answer that came for a step with others, whose own
    /// commits do not count. `is_overtaken` is for those of other operations.
    pub(in crate::sync) const fn judge_from(&mut self, epoch: u64, is_overtaken: bool) {
        self.seen_epoch = epoch;
        self.excuse = if is_overtaken {
            RollbackExcuse::Overtaken
        } else {
            RollbackExcuse::None
        };
    }

    /// Whether the query is sent again because another operation overtook it.
    pub(in crate::sync) const fn was_overtaken(&self) -> bool {
        matches!(self.excuse, RollbackExcuse::Spent)
    }

    /// What was read is in use or given up, so a later query repeats none of it.
    pub(in crate::sync) const fn settle(&mut self) {
        self.excuse = RollbackExcuse::None;
    }

    /// A new query is judged by what happens after it.
    pub(in crate::sync) fn query_sent(&mut self) {
        if self.excuse == RollbackExcuse::Overtaken {
            self.excuse = RollbackExcuse::None;
        }
    }

    /// Whether the query that `err` refuses should be sent again, which is
    /// granted once.
    pub(in crate::sync) fn excuses(&mut self, err: &SyncError) -> bool {
        let excused = self.excuse == RollbackExcuse::Overtaken && is_rollback_refusal(err);
        if excused {
            self.excuse = RollbackExcuse::Spent;
        }
        excused
    }
}
