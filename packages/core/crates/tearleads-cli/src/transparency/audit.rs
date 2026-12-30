//! Independent cryptographic transparency log auditor (`tearleads transparency audit`).
//!
//! Audits every log pinned in the trust manifest (`globalLog` and `orgShards`):
//! verifies ML-DSA-87 signatures, records signed rollback/equivocation against
//! genesis and durable pins BEFORE witness/metadata/freshness gates (preventing
//! forensic evasion), checks witness quorums and freshness ceilings with a
//! per-log fresh clock read right after `fetch_checkpoint`, verifies RFC 9162
//! consistency proofs, replays `0..signedTreeSize` with full RFC 6962 Merkle
//! root reconstruction and `tearleads-core` lineage rules, and atomically
//! advances `transparency_log_pins` only after every check passes.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::transparency_pins::{
    ExpectedTransparencyPin, TransparencyLogPin, TransparencyLogPinAdvance,
    VerifiedCandidateWitnessed, advance_transparency_log_pin_cas, get_transparency_log_pin,
};
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::transparency::{
    SignedTransparencyCheckpoint, TransparencyFreshnessStatus, TransparencyTrustManifest,
    TrustedTransparencyLog, UnwitnessedCheckpointQueue, VerifiedWitnessQuorum,
    check_checkpoint_pair_equivocation, evaluate_transparency_freshness,
};
use tearleads_engine::keyring::format_unix_ms_iso8601;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_sync_account_store, resolve_api_origin,
    resolve_credential, with_authenticated_session,
};
use crate::trace::Tracer;

use super::consistency::{
    AuditViolationContext, check_pin_rollback_or_equivocation, record_audit_violation,
    verify_all_consistency_links, verify_log_sig_and_genesis,
};
use super::entries::{EntryAuditError, audit_log_entries};
use super::http::{CheckpointApiResponse, fetch_checkpoint};
use super::report::write_audit_report;

/// Verified audit outcome for one pinned transparency log.
#[derive(Debug, Clone)]
pub(super) struct AuditLogReport {
    pub(super) log_id: String,
    pub(super) organization_id: Option<String>,
    pub(super) log_status: String,
    pub(super) freshness: &'static str,
    pub(super) effective_lag_seconds: u64,
    pub(super) previous_tree_size: Option<u64>,
    pub(super) signed_tree_size: u64,
    pub(super) witnessed_tree_size: u64,
    pub(super) log_root: String,
    pub(super) entries_audited: u64,
    pub(super) visible_entries_verified: u64,
    pub(super) opaque_entries_count: u64,
    pub(super) consistency_verified: bool,
    pub(super) merkle_root_verified: bool,
    pub(super) two_factor_withheld_org_ids: Vec<String>,
}

/// Aggregate report emitted by `tearleads transparency audit`.
#[derive(Debug, Clone)]
pub(super) struct TransparencyAuditReport {
    pub(super) tier: String,
    pub(super) api_origin: String,
    pub(super) logs: Vec<AuditLogReport>,
}

/// Executes `tearleads transparency audit`.
pub(super) fn run_transparency_audit<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    manifest: &TransparencyTrustManifest,
    json_out: bool,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let api_origin = resolve_api_origin(env, global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let mut store = open_sync_account_store(env, global, &cred)?;
    let clock = env.clock;

    let report = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        tracer,
        io,
        |client, _auth, _rng| {
            audit_manifest_logs(
                client,
                manifest,
                store.db_mut(),
                &api_origin,
                &clock,
                tracer,
            )
        },
    )?;

    write_audit_report(&report, json_out, io)
}

/// Audits `manifest.global_log` and every `manifest.org_shards` log using a
/// caller-supplied `clock` sampled fresh right after each log's checkpoint
/// fetch. Continues auditing remaining logs when one fails so a failing global
/// log cannot hide violations or rollback incidents on org shards.
pub(super) fn audit_manifest_logs<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    S: StoragePort + ?Sized,
>(
    client: &mut SyncHttpClient<'_, H, K>,
    manifest: &TransparencyTrustManifest,
    store: &mut S,
    api_origin: &str,
    clock: &dyn ClockPort,
    tracer: &Tracer,
) -> Result<TransparencyAuditReport, CliError> {
    let mut logs = Vec::with_capacity(1 + manifest.org_shards.len());
    let mut failures: Vec<String> = Vec::new();
    let mut audit_ctx = AuditExecContext {
        client,
        manifest,
        store,
        api_origin,
        clock,
        tracer,
    };

    match audit_single_log(&mut audit_ctx, &manifest.global_log, None) {
        Ok(rep) => logs.push(rep),
        Err(err) => failures.push(err.to_string()),
    }
    for (org_id, shard) in &manifest.org_shards {
        match audit_single_log(&mut audit_ctx, shard, Some(org_id.as_str())) {
            Ok(rep) => logs.push(rep),
            Err(err) => failures.push(err.to_string()),
        }
    }

    if failures.is_empty() {
        return Ok(TransparencyAuditReport {
            tier: manifest.tier.as_str().to_owned(),
            api_origin: api_origin.to_owned(),
            logs,
        });
    }
    if failures.len() == 1 {
        return Err(CliError::Runtime(failures.remove(0)));
    }
    Err(CliError::Runtime(format!(
        "transparency audit failed on {} logs: {}",
        failures.len(),
        failures.join("; ")
    )))
}

struct AuditExecContext<
    'ctx,
    'client,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    S: StoragePort + ?Sized,
> {
    client: &'ctx mut SyncHttpClient<'client, H, K>,
    manifest: &'ctx TransparencyTrustManifest,
    store: &'ctx mut S,
    api_origin: &'ctx str,
    clock: &'ctx dyn ClockPort,
    tracer: &'ctx Tracer,
}

struct PairVerifyInput<'a> {
    now_unix_seconds: u64,
    now_iso: &'a str,
    org_id: Option<&'a str>,
    existing_pin: Option<&'a TransparencyLogPin>,
}

impl<'a> PairVerifyInput<'a> {
    const fn violation_ctx(
        &self,
        log_id: &'a str,
        trust_domain: &'a str,
        candidate_seen: Option<&'a SignedTransparencyCheckpoint>,
        candidate_witnessed: Option<&'a SignedTransparencyCheckpoint>,
    ) -> AuditViolationContext<'a> {
        AuditViolationContext {
            log_id,
            trust_domain,
            organization_id: self.org_id,
            durable_pin: self.existing_pin,
            candidate_seen,
            candidate_witnessed,
            now_iso: self.now_iso,
        }
    }
}

/// Verifies ML-DSA-87 log signatures and checks signed rollback/equivocation
/// against genesis and durable pins FIRST (before checking missing witnesses,
/// metadata parity, witness quorum, or freshness), so a server cannot evade
/// durable `security_incidents` recording by attaching stale/missing witnesses.
fn verify_signed_and_witnessed_pair<
    'a,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    S: StoragePort + ?Sized,
>(
    ctx: &mut AuditExecContext<'_, '_, H, K, S>,
    cp_resp: &'a CheckpointApiResponse,
    trusted_log: &TrustedTransparencyLog,
    input: &PairVerifyInput<'_>,
) -> Result<
    (
        &'a SignedTransparencyCheckpoint,
        &'a SignedTransparencyCheckpoint,
        VerifiedWitnessQuorum,
    ),
    CliError,
> {
    let log_id = &trusted_log.log_id;
    let signed_cp = cp_resp.signed_checkpoint.as_ref().ok_or_else(|| {
        CliError::Runtime(format!(
            "transparency log '{log_id}' has no signed checkpoint"
        ))
    })?;
    let seen_vctx = input.violation_ctx(log_id, ctx.api_origin, Some(signed_cp), None);
    let signed_note =
        verify_log_sig_and_genesis(ctx.store, trusted_log, signed_cp, &seen_vctx, "signed")?;
    if let Some(pin) = input.existing_pin {
        check_pin_rollback_or_equivocation(
            ctx.store,
            &seen_vctx,
            &pin.latest_seen_checkpoint,
            signed_cp,
            "seen checkpoint",
        )?;
    }

    let witnessed_cp = cp_resp.witnessed_checkpoint.as_ref().ok_or_else(|| {
        CliError::Runtime(format!(
            "transparency log '{log_id}' has no witnessed checkpoint"
        ))
    })?;
    let pair_vctx =
        input.violation_ctx(log_id, ctx.api_origin, Some(signed_cp), Some(witnessed_cp));
    let witnessed_note = verify_log_sig_and_genesis(
        ctx.store,
        trusted_log,
        witnessed_cp,
        &pair_vctx,
        "witnessed",
    )?;
    if let Some(prev_witnessed) = input
        .existing_pin
        .and_then(|pin| pin.latest_witnessed_checkpoint.as_ref())
    {
        check_pin_rollback_or_equivocation(
            ctx.store,
            &pair_vctx,
            prev_witnessed,
            witnessed_cp,
            "witnessed checkpoint",
        )?;
    }
    if let Err(err) = check_checkpoint_pair_equivocation(&witnessed_note, &signed_note) {
        let note =
            record_audit_violation(ctx.store, &pair_vctx, KeyingVerificationCode::Equivocation);
        return Err(CliError::Runtime(format!(
            "checkpoint pair equivocation for '{log_id}': {err}{note}"
        )));
    }

    verify_checkpoint_metadata(cp_resp, trusted_log)?;
    if signed_cp.unsigned.tree_size != cp_resp.signed_tree_size {
        return Err(CliError::Runtime(format!(
            "signedTreeSize ({}) disagrees with signedCheckpoint.treeSize ({}) for '{log_id}'",
            cp_resp.signed_tree_size, signed_cp.unsigned.tree_size
        )));
    }
    if witnessed_cp.unsigned.tree_size != cp_resp.witnessed_tree_size {
        return Err(CliError::Runtime(format!(
            "witnessedTreeSize ({}) disagrees with witnessedCheckpoint.treeSize ({}) for '{log_id}'",
            cp_resp.witnessed_tree_size, witnessed_cp.unsigned.tree_size
        )));
    }
    if witnessed_cp.unsigned.tree_size > signed_cp.unsigned.tree_size {
        return Err(CliError::Runtime(format!(
            "witnessed checkpoint size ({}) exceeds signed checkpoint size ({}) for '{log_id}'",
            witnessed_cp.unsigned.tree_size, signed_cp.unsigned.tree_size
        )));
    }
    let (_, verified_quorum) = trusted_log
        .verify_witnessed_checkpoint(witnessed_cp, input.now_unix_seconds)
        .map_err(|err| {
            CliError::Runtime(format!(
                "witnessed checkpoint refused for '{log_id}': {err}"
            ))
        })?;
    Ok((signed_cp, witnessed_cp, verified_quorum))
}

fn audit_single_log<H: HttpPort + ?Sized, K: ClockPort + ?Sized, S: StoragePort + ?Sized>(
    ctx: &mut AuditExecContext<'_, '_, H, K, S>,
    trusted_log: &TrustedTransparencyLog,
    org_id: Option<&str>,
) -> Result<AuditLogReport, CliError> {
    let log_id = &trusted_log.log_id;
    let existing_pin = get_transparency_log_pin(ctx.store, log_id)?;
    let expected_pin = ExpectedTransparencyPin::from_pin(existing_pin.as_ref());

    let cp_resp = ctx.tracer.span("fetch transparency checkpoint", || {
        fetch_checkpoint(ctx.client, log_id)
    })?;
    let now_ms = ctx.clock.now_ms();
    let now_unix_seconds = now_ms / 1_000;
    let updated_at = format_unix_ms_iso8601(now_ms);

    let (signed_cp, witnessed_cp, verified_quorum) = verify_signed_and_witnessed_pair(
        ctx,
        &cp_resp,
        trusted_log,
        &PairVerifyInput {
            now_unix_seconds,
            now_iso: &updated_at,
            org_id,
            existing_pin: existing_pin.as_ref(),
        },
    )?;

    let vctx = AuditViolationContext {
        log_id,
        trust_domain: ctx.api_origin,
        organization_id: org_id,
        durable_pin: existing_pin.as_ref(),
        candidate_seen: Some(signed_cp),
        candidate_witnessed: Some(witnessed_cp),
        now_iso: &updated_at,
    };

    let freshness = evaluate_audit_freshness(
        existing_pin.as_ref(),
        signed_cp,
        witnessed_cp,
        verified_quorum.quorum_cosignature_age_seconds,
        now_unix_seconds,
    )?;

    let consistency_verified = verify_all_consistency_links(
        ctx.client,
        ctx.store,
        trusted_log,
        signed_cp,
        witnessed_cp,
        &vctx,
    )?;

    let entry_audit = match audit_log_entries(ctx.client, ctx.manifest, trusted_log, signed_cp) {
        Ok(outcome) => outcome,
        Err(EntryAuditError::SecurityViolation { code, error }) => {
            let note = record_audit_violation(ctx.store, &vctx, code);
            return Err(CliError::Runtime(format!("{error}{note}")));
        }
        Err(EntryAuditError::Other(err)) => return Err(err),
    };

    let _ = advance_transparency_log_pin_cas(
        ctx.store,
        &TransparencyLogPinAdvance {
            expected: &expected_pin,
            candidate_seen: signed_cp,
            candidate_witnessed: Some(VerifiedCandidateWitnessed {
                checkpoint: witnessed_cp,
                quorum: &verified_quorum,
            }),
            now_unix_seconds,
            updated_at: &updated_at,
        },
    )?;

    let (freshness_label, effective_lag_seconds) = freshness_summary(freshness);

    Ok(AuditLogReport {
        log_id: log_id.clone(),
        organization_id: org_id.map(str::to_owned),
        log_status: cp_resp.status.clone(),
        freshness: freshness_label,
        effective_lag_seconds,
        previous_tree_size: existing_pin
            .as_ref()
            .map(|p| p.latest_seen_checkpoint.unsigned.tree_size),
        signed_tree_size: signed_cp.unsigned.tree_size,
        witnessed_tree_size: witnessed_cp.unsigned.tree_size,
        log_root: signed_cp.unsigned.log_root.clone(),
        entries_audited: entry_audit.entries_audited,
        visible_entries_verified: entry_audit.visible_verified,
        opaque_entries_count: entry_audit.opaque_count,
        consistency_verified,
        merkle_root_verified: entry_audit.merkle_root_verified,
        two_factor_withheld_org_ids: entry_audit.withheld_org_ids,
    })
}

const fn freshness_summary(status: TransparencyFreshnessStatus) -> (&'static str, u64) {
    match status {
        TransparencyFreshnessStatus::Fresh {
            effective_lag_seconds,
            ..
        } => ("fresh", effective_lag_seconds),
        TransparencyFreshnessStatus::Degraded {
            effective_lag_seconds,
            ..
        } => ("degraded", effective_lag_seconds),
        TransparencyFreshnessStatus::Expired {
            effective_lag_seconds,
            ..
        } => ("expired", effective_lag_seconds),
    }
}

fn verify_checkpoint_metadata(
    resp: &CheckpointApiResponse,
    trusted_log: &TrustedTransparencyLog,
) -> Result<(), CliError> {
    let log_id = &trusted_log.log_id;
    let expected_fp = trusted_log.log_key_fingerprint();
    if resp.log_key_fingerprint != expected_fp {
        return Err(CliError::Runtime(format!(
            "server logKeyFingerprint '{}' does not match pinned manifest fingerprint '{expected_fp}' for '{log_id}'",
            resp.log_key_fingerprint
        )));
    }
    if resp.genesis_tree_size != trusted_log.genesis_anchor.tree_size
        || resp.genesis_log_root != trusted_log.genesis_anchor.log_root
    {
        return Err(CliError::Runtime(format!(
            "server genesis anchor ({}, {}) does not match pinned manifest for '{log_id}'",
            resp.genesis_tree_size, resp.genesis_log_root
        )));
    }
    if resp.source_checkpoint != trusted_log.genesis_anchor.source_checkpoint {
        return Err(CliError::Runtime(format!(
            "server sourceCheckpoint does not match pinned manifest for '{log_id}'"
        )));
    }
    Ok(())
}

fn evaluate_audit_freshness(
    existing_pin: Option<&TransparencyLogPin>,
    signed_cp: &SignedTransparencyCheckpoint,
    witnessed_cp: &SignedTransparencyCheckpoint,
    quorum_age_seconds: u64,
    now_unix_seconds: u64,
) -> Result<TransparencyFreshnessStatus, CliError> {
    let mut queue = existing_pin.map_or_else(UnwitnessedCheckpointQueue::new, |pin| {
        pin.unwitnessed_checkpoints.clone()
    });
    queue.record(
        signed_cp.unsigned.tree_size,
        witnessed_cp.unsigned.tree_size,
        now_unix_seconds,
    );
    let status = evaluate_transparency_freshness(quorum_age_seconds, &queue, now_unix_seconds);
    if !status.allows_online_reads() {
        return Err(CliError::Runtime(format!(
            "transparency witness freshness expired for '{}' (effective lag {}s)",
            signed_cp.unsigned.log_id,
            status.effective_lag_seconds()
        )));
    }
    Ok(status)
}
