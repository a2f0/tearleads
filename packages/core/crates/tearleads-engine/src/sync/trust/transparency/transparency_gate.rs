//! Shared online Gate 3 transparency transport and enforcement gate for
//! `tearleads-engine` sync workflows (`#3771`).
//!
//! Captures durable `transparency_log_pins` before an online request, encodes
//! canonical `X-Tearleads-Known-Checkpoints`, parses the server's unified
//! `transparencyProof` response envelope, and runs atomic
//! [`enforce_transparency_proof_with_commit`] so caller SQLite state and dual
//! log pins advance in one savepoint (or roll back together while retaining
//! durable security incidents / monotonic anti-rollback pins).

use serde_json::Value;
use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpRequest, StoragePort, TransparencyStepTape,
    TransparencyTapeSnapshot, TransparencyTapeStepState,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::{
    TransparencyLeaf, TransparencyProofEnvelope, TransparencyTrustManifest,
    TransparencyVerificationPolicy, VerifiedRootIdentityPop, encode_known_checkpoints_json,
    parse_transparency_proof_envelope,
};

use crate::sync::crawl::containers_types::parse_iso8601_utc_nanos;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::{SyncError, artifact_from_json};
use crate::transparency::{
    CapturedTransparencyPins, TransparencyEnforcementContext, TransparencyEnforcementError,
    TransparencyEnforcementOutcome, TransparencyLogScope, capture_expected_transparency_pins,
    capture_expected_transparency_pins_with_rows, capture_transparency_pins_from_snapshot,
    enforce_transparency_proof_with_commit,
};

#[path = "transparency_gate_tape.rs"]
mod tape_support;
pub use tape_support::recorded_violation_to_sync_error;

/// Canonical HTTP request header carrying client-known transparency checkpoints.
pub const KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER: &str = "X-Tearleads-Known-Checkpoints";

/// Maximum automatic recapture-and-retry attempts when a concurrent local
/// request advances a durable transparency pin while an HTTP request was in
/// flight (without any detected rollback or equivocation). Sized to cover
/// `MAX_PARALLEL_GROUP_READS` (`4`) concurrent foreground reads sharing one
/// global log pin.
pub const MAX_TRANSPARENCY_CONCURRENT_RETRIES: u8 = 4;

/// Captures durable `transparency_log_pins` for `scopes` and builds the
/// corresponding `X-Tearleads-Known-Checkpoints` HTTP header.
///
/// # Errors
/// Returns [`SyncError`] on invalid trust manifest, storage error, or header
/// encoding failure.
pub fn capture_transparency_request<S: StoragePort + ?Sized>(
    storage: &mut S,
    manifest: &TransparencyTrustManifest,
    scopes: &[TransparencyLogScope],
) -> Result<(CapturedTransparencyPins, HttpHeader), SyncError> {
    let captured = capture_expected_transparency_pins(storage, manifest, scopes)
        .map_err(TransparencyEnforcementError::into_sync_error)?;
    let header = build_known_checkpoints_header(&captured)?;
    Ok((captured, header))
}

/// Captures the global transparency log pin (used by global user-scoped
/// endpoints such as `GET /auth/user-identity/:userId`) and builds its
/// outbound `X-Tearleads-Known-Checkpoints` header.
///
/// # Errors
/// Returns [`SyncError`] on invalid trust manifest, storage error, or encoding
/// failure.
pub fn capture_global_transparency_request<S: StoragePort + ?Sized>(
    storage: &mut S,
    manifest: &TransparencyTrustManifest,
) -> Result<(CapturedTransparencyPins, HttpHeader), SyncError> {
    capture_transparency_request(storage, manifest, &[TransparencyLogScope::Global])
}

/// Encodes `captured` pins into the canonical `X-Tearleads-Known-Checkpoints`
/// HTTP request header.
///
/// # Errors
/// Returns [`SyncError`] if encoding fails.
pub fn build_known_checkpoints_header(
    captured: &CapturedTransparencyPins,
) -> Result<HttpHeader, SyncError> {
    let value = encode_known_checkpoints_json(captured.known_checkpoints())
        .map_err(|refusal| SyncError::TransparencyProofRefused(Box::new(refusal)))?;
    Ok(HttpHeader {
        name: KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER.to_owned(),
        value,
    })
}

/// Parses and validates the required `transparencyProof` JSON object on an
/// online API response. Fails closed when missing, `null`, or malformed.
///
/// # Errors
/// Returns [`SyncError::TransparencyProofRefused`] on missing or invalid
/// `transparencyProof`.
pub fn parse_response_transparency_proof(
    resp: &Value,
    operation: &str,
) -> Result<TransparencyProofEnvelope, SyncError> {
    let Some(proof_val) = resp.get("transparencyProof") else {
        return Err(SyncError::TransparencyProofRefused(Box::new(
            KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("{operation} response missing required transparencyProof"),
            ),
        )));
    };
    if !proof_val.is_object() {
        return Err(SyncError::TransparencyProofRefused(Box::new(
            KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                format!("{operation} transparencyProof must be a JSON object"),
            ),
        )));
    }
    let canonical = artifact_from_json(proof_val)?;
    parse_transparency_proof_envelope(&canonical.json)
        .map_err(|refusal| SyncError::TransparencyProofRefused(Box::new(refusal)))
}

/// Parses a UTC ISO-8601 timestamp into Unix epoch seconds for witness
/// freshness validation.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `now_iso` is not a valid non-negative
/// UTC ISO-8601 timestamp.
pub fn parse_now_unix_seconds(now_iso: &str) -> Result<u64, SyncError> {
    let (secs, _nanos) = parse_iso8601_utc_nanos(now_iso).ok_or_else(|| {
        SyncError::Protocol(format!(
            "invalid UTC ISO-8601 timestamp for transparency freshness: {now_iso}"
        ))
    })?;
    u64::try_from(secs).map_err(|_| {
        SyncError::Protocol(format!(
            "pre-epoch timestamp for transparency freshness: {now_iso}"
        ))
    })
}

/// Audit metadata attached to durable security incidents recorded during online
/// response transparency verification.
#[derive(Debug, Clone, Copy)]
pub struct TransparencyAuditScope<'a> {
    /// Canonical trust domain URL (e.g. `api_origin`).
    pub trust_domain: Option<&'a str>,
    /// Operation tag (e.g. `"auth.user_identity"`).
    pub operation: &'a str,
    /// Optional organization scope.
    pub organization_id: Option<&'a str>,
    /// Canonical UTC ISO-8601 timestamp for `updated_at` and incidents.
    pub now_iso: &'a str,
}

/// Parameters for enforcing an online API response's `transparencyProof`.
#[derive(Debug, Clone, Copy)]
pub struct ResponseTransparencyCheck<'a> {
    /// Active client transparency trust manifest.
    pub manifest: &'a TransparencyTrustManifest,
    /// Pre-request durable pins captured for `X-Tearleads-Known-Checkpoints`
    /// and atomic CAS advancement.
    pub captured: &'a CapturedTransparencyPins,
    /// Required transparency leaves proven by the response.
    pub required_leaves: &'a [TransparencyLeaf],
    /// Additional log IDs required beyond those named by `required_leaves`.
    pub required_log_ids: &'a [&'a str],
    /// Verification freshness and witness-threshold policy.
    pub policy: TransparencyVerificationPolicy,
    /// Audit metadata attached to any recorded security incident.
    pub audit: TransparencyAuditScope<'a>,
}

/// Parameters for enforcing a verified `root_identity_pop` leaf from
/// `GET /auth/user-identity/:userId`.
#[derive(Debug, Clone, Copy)]
pub struct RootIdentityTransparencyCheck<'a> {
    /// Active client transparency trust manifest.
    pub manifest: &'a TransparencyTrustManifest,
    /// Canonical trust domain URL (`api_origin`).
    pub api_origin: &'a str,
    /// Optional organization scope for recorded security incidents.
    pub organization_id: Option<&'a str>,
    /// Canonical UTC ISO-8601 timestamp for freshness and persistence.
    pub now_iso: &'a str,
    /// Cryptographically verified root identity proof-of-possession.
    pub verified_pop: &'a VerifiedRootIdentityPop,
}

/// Parses `resp["transparencyProof"]` and runs atomic
/// [`enforce_transparency_proof_with_commit`], executing `on_verified` inside
/// the same SQLite savepoint as dual-pin CAS advancement.
///
/// Direct callers must invoke this outside any enclosing SQLite transaction or
/// outer savepoint; tape/answered replay drivers are the sole exception because
/// they snapshot and re-persist monotonic pins and rolled-back security
/// incidents outside the outer savepoint.
///
/// # Errors
/// Returns [`SyncError`] on missing/invalid proof, cryptographic/consistency
/// refusal, rollback/equivocation (`TransparencySecurityViolation`), expired
/// witness freshness (`TransparencyWitnessFreshnessExpired`), or commit error.
pub fn enforce_response_transparency_with_commit<S, T, F>(
    storage: &mut S,
    check: &ResponseTransparencyCheck<'_>,
    resp: &Value,
    on_verified: F,
) -> Result<TransparencyEnforcementOutcome<T>, SyncError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut dyn StoragePort) -> Result<T, SyncError>,
{
    let envelope = parse_response_transparency_proof(resp, check.audit.operation)?;
    let now_unix_seconds = parse_now_unix_seconds(check.audit.now_iso)?;
    let ctx = TransparencyEnforcementContext {
        manifest: check.manifest,
        captured: check.captured,
        envelope: &envelope,
        required_leaves: check.required_leaves,
        required_log_ids: check.required_log_ids,
        policy: check.policy,
        trust_domain: check.audit.trust_domain,
        operation: check.audit.operation,
        organization_id: check.audit.organization_id,
        now_unix_seconds,
        now_iso: check.audit.now_iso,
    };
    enforce_transparency_proof_with_commit(storage, &ctx, |tx, _verified| on_verified(tx))
        .map_err(TransparencyEnforcementError::into_sync_error)
}

/// Convenience helper for enforcing a verified `root_identity_pop` leaf from
/// `GET /auth/user-identity/:userId` atomically with `on_verified`.
///
/// # Errors
/// Returns [`SyncError`] on missing/forged/rolled-back/expired proof or
/// storage failure.
pub fn enforce_root_identity_transparency_with_commit<S, T, F>(
    storage: &mut S,
    captured: &CapturedTransparencyPins,
    check: &RootIdentityTransparencyCheck<'_>,
    resp: &Value,
    on_verified: F,
) -> Result<TransparencyEnforcementOutcome<T>, SyncError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut dyn StoragePort) -> Result<T, SyncError>,
{
    let leaves = [check.verified_pop.to_transparency_leaf()];
    let response_check = ResponseTransparencyCheck {
        manifest: check.manifest,
        captured,
        required_leaves: &leaves,
        required_log_ids: &[],
        policy: TransparencyVerificationPolicy::default(),
        audit: TransparencyAuditScope {
            trust_domain: Some(check.api_origin),
            operation: "auth.user_identity",
            organization_id: check.organization_id,
            now_iso: check.now_iso,
        },
    };
    enforce_response_transparency_with_commit(storage, &response_check, resp, on_verified)
}

/// Captured transparency pins paired with their optional tape-replay slot so
/// tape-replaying workflows stay deterministic when concurrent requests move
/// durable `transparency_log_pins`.
#[derive(Debug, Clone)]
pub struct TapeCapturedTransparency {
    /// Captured durable pins used for `X-Tearleads-Known-Checkpoints` and CAS.
    pub captured: CapturedTransparencyPins,
    /// Optional `(slot, prior_state)` recorded in [`TransparencyStepTape`].
    pub tape_slot: Option<(usize, TransparencyTapeStepState)>,
}

/// Captures global transparency pins using `tape` when replaying a tape-driven
/// workflow, or live SQLite otherwise, and builds `X-Tearleads-Known-Checkpoints`.
///
/// # Errors
/// Returns [`SyncError`] on invalid manifest, storage failure, or encoding error.
pub fn capture_global_transparency_request_with_tape<S: StoragePort + ?Sized>(
    storage: &mut S,
    manifest: &TransparencyTrustManifest,
    key: &str,
    tape: Option<&mut TransparencyStepTape>,
) -> Result<(TapeCapturedTransparency, HttpHeader), SyncError> {
    if let Some(tape) = tape {
        if let Some((slot, snap)) = tape.replay_next(key) {
            let captured = capture_transparency_pins_from_snapshot(manifest, &snap.captured_pins)
                .map_err(TransparencyEnforcementError::into_sync_error)?;
            let header = build_known_checkpoints_header(&captured)?;
            return Ok((
                TapeCapturedTransparency {
                    captured,
                    tape_slot: Some((slot, snap.state)),
                },
                header,
            ));
        }
        let (captured, rows) = capture_expected_transparency_pins_with_rows(
            storage,
            manifest,
            &[TransparencyLogScope::Global],
        )
        .map_err(TransparencyEnforcementError::into_sync_error)?;
        let header = build_known_checkpoints_header(&captured)?;
        let slot = tape.record_next(TransparencyTapeSnapshot {
            key: key.to_owned(),
            captured_pins: rows,
            state: TransparencyTapeStepState::Pending,
        });
        return Ok((
            TapeCapturedTransparency {
                captured,
                tape_slot: Some((slot, TransparencyTapeStepState::Pending)),
            },
            header,
        ));
    }
    let (captured, header) = capture_global_transparency_request(storage, manifest)?;
    Ok((
        TapeCapturedTransparency {
            captured,
            tape_slot: None,
        },
        header,
    ))
}

/// Builds a `GET /auth/user-identity/{user_id}` request inside a step machine,
/// capturing global transparency pins (via `deps.exec`'s active tape if any)
/// and attaching `X-Tearleads-Known-Checkpoints` when a manifest is configured.
///
/// # Errors
/// Returns [`SyncError`] on manifest/storage/request construction failure.
#[inline(never)]
pub(in crate::sync) fn build_identity_transparency_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    user_id: &str,
) -> Result<(Option<Box<TapeCapturedTransparency>>, HttpRequest), SyncError> {
    let path = format!("/auth/user-identity/{user_id}");
    if let Some(manifest) = deps.exec.transparency_manifest().cloned() {
        let (captured, header) = capture_global_transparency_request_with_tape(
            deps.storage,
            &manifest,
            &path,
            deps.exec.transparency_tape_mut(),
        )?;
        let req = deps.env.build_json_request_with_headers(
            HttpMethod::Get,
            &path,
            None,
            true,
            &[header],
        )?;
        Ok((Some(Box::new(captured)), req))
    } else {
        let req = deps
            .env
            .build_json_request(HttpMethod::Get, &path, None, true)?;
        Ok((None, req))
    }
}

/// Tape-aware wrapper around [`enforce_root_identity_transparency_with_commit`].
/// Reuses recorded `Verified` / `ConcurrentPinAdvance` outcomes on subsequent
/// tape replay passes (still executing `on_verified` and monotonic pin merges
/// so caller SQLite writes and verified pins replay into the active savepoint)
/// and records first-pass verification outcomes back into `tape`.
///
/// # Errors
/// Returns [`SyncError`] on missing/forged/rolled-back/expired proof or storage error.
pub fn enforce_root_identity_transparency_with_tape<S, T, F>(
    storage: &mut S,
    captured: &TapeCapturedTransparency,
    tape: Option<&mut TransparencyStepTape>,
    check: &RootIdentityTransparencyCheck<'_>,
    resp: &Value,
    on_verified: F,
) -> Result<TransparencyEnforcementOutcome<T>, SyncError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut dyn StoragePort) -> Result<T, SyncError>,
{
    if let Some((_, ref prior_state)) = captured.tape_slot
        && !matches!(prior_state, TransparencyTapeStepState::Pending)
    {
        return tape_support::replay_taped_transparency_state(storage, prior_state, on_verified);
    }
    let result = enforce_root_identity_transparency_with_commit(
        storage,
        &captured.captured,
        check,
        resp,
        on_verified,
    );
    if let (Some((slot, _)), Some(tape)) = (&captured.tape_slot, tape) {
        tape_support::record_taped_transparency_result(tape, *slot, &result);
    }
    result
}

impl DefaultSyncLaneExecutor {
    /// Configures the transparency trust manifest enforced by sync step machines.
    pub fn set_transparency_manifest(&mut self, manifest: Option<TransparencyTrustManifest>) {
        self.transparency_manifest = manifest;
    }

    /// Returns the configured transparency trust manifest, if online enforcement is enabled.
    #[must_use]
    pub const fn transparency_manifest(&self) -> Option<&TransparencyTrustManifest> {
        self.transparency_manifest.as_ref()
    }

    pub(in crate::sync) fn swap_transparency_tape(
        &mut self,
        next: Option<TransparencyStepTape>,
    ) -> Option<TransparencyStepTape> {
        std::mem::replace(&mut self.transparency_tape, next)
    }

    pub(in crate::sync) fn transparency_tape_mut(&mut self) -> Option<&mut TransparencyStepTape> {
        self.transparency_tape.as_mut()
    }
}

/// Checks and increments `retries` after a concurrent pin advance, returning a
/// transient [`SyncError::ReadDeferred`] error once
/// [`MAX_TRANSPARENCY_CONCURRENT_RETRIES`] is exhausted so callers retry later
/// instead of permanently refusing a valid member or record.
///
/// # Errors
/// Returns [`SyncError::ReadDeferred`] when `retries` has reached the retry cap.
pub fn advance_concurrent_pin_retry(
    operation: &str,
    retries: &mut u8,
    moved_log_ids: &[String],
) -> Result<(), SyncError> {
    if *retries >= MAX_TRANSPARENCY_CONCURRENT_RETRIES {
        return Err(SyncError::ReadDeferred(format!(
            "{operation} exhausted transparency concurrent pin retries for logs [{}]",
            moved_log_ids.join(", ")
        )));
    }
    *retries += 1;
    Ok(())
}

#[cfg(test)]
#[path = "transparency_gate_tests.rs"]
pub(crate) mod transparency_gate_tests;

#[cfg(test)]
#[path = "transparency_gate_step_tests.rs"]
mod transparency_gate_step_tests;

#[cfg(test)]
#[path = "transparency_gate_retry_tests.rs"]
mod transparency_gate_retry_tests;
