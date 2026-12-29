//! Pure unified multi-log Gate 3 `TransparencyProofEnvelope` verifier
//! enforcing scope-to-`logId` binding, ML-DSA-87 log signatures, `M-of-N`
//! witness quorums, equal-`treeSize` `(logRoot, mapRoot)` equivocation,
//! rollback refusal, RFC 9162 consistency/inclusion proofs, and dual-timer
//! freshness (`15m` normal, `24h` fail-closed ceiling).

use std::collections::{BTreeMap, BTreeSet};

use super::c2sp::C2spCheckpointNote;
use super::checkpoint::check_checkpoint_pair_equivocation;
use super::envelope_parse::{
    LogProofBundle, MAX_ENVELOPE_INCLUSIONS, MAX_ENVELOPE_LOGS, TransparencyInclusionProofEntry,
    TransparencyProofEnvelope,
};
pub use super::envelope_types::{
    ExpectedLogPinAnchor, TransparencyPinAnchor, TransparencyProofError,
    TransparencyProofFailureKind, TransparencyVerificationPolicy, VerifiedLeafInclusion,
    VerifiedLogProofBundle, VerifiedTransparencyProofEnvelope, verify_bridge_consistency,
    verify_checkpoint_pair_consistency,
};
use super::envelope_types::{
    check_floor_consistency_digests, map_tree_refusal, parse_digest_slice, parse_expected_anchors,
    verify_checkpoint_pair_consistency_digests,
};
use super::frame::{digest_from_hex, rfc6962_leaf_hash};
use super::freshness::evaluate_transparency_freshness;
use super::leaf::{MAX_TRANSPARENCY_SAFE_INT, TransparencyLeaf};
use super::manifest::{TransparencyTrustManifest, TrustedTransparencyLog};
use super::verify::rfc6962_verify_inclusion;
use super::witness::verify_witness_quorum;
use super::{
    Checkpoint, Digest, InclusionProof, MAX_CONSISTENCY_PROOF_LEN, MAX_INCLUSION_PATH_LEN,
};
use crate::encode_lower_hex;
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};

fn index_inclusions(
    inclusions: &[TransparencyInclusionProofEntry],
) -> KeyingResult<BTreeMap<&str, (u64, Vec<Digest>)>> {
    if inclusions.len() > MAX_ENVELOPE_INCLUSIONS {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency log proof bundle.inclusions exceeds maximum cap",
        );
    }
    let mut map = BTreeMap::new();
    for entry in inclusions {
        if digest_from_hex(&entry.leaf_hash).is_none() {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "transparency inclusion proof leafHash must be 64-character lowercase hex",
            );
        }
        if entry.leaf_index > MAX_TRANSPARENCY_SAFE_INT {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency inclusion proof leafIndex exceeds safe integer bound",
            );
        }
        let audit_path = parse_digest_slice(
            &entry.audit_path,
            MAX_INCLUSION_PATH_LEN,
            "transparency inclusion auditPath",
        )?;
        if map
            .insert(entry.leaf_hash.as_str(), (entry.leaf_index, audit_path))
            .is_some()
        {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "transparency log proof bundle contains duplicate inclusion leafHash",
            );
        }
    }
    Ok(map)
}

fn verify_required_inclusions(
    trusted_log: &TrustedTransparencyLog,
    current_note: &C2spCheckpointNote,
    witnessed_note: &C2spCheckpointNote,
    inclusions: &BTreeMap<&str, (u64, Vec<Digest>)>,
    required_leaves: &[&TransparencyLeaf],
    require_witnessed_inclusion: bool,
) -> KeyingResult<Vec<VerifiedLeafInclusion>> {
    let target_note = if require_witnessed_inclusion {
        witnessed_note
    } else {
        current_note
    };
    let target_cp = Checkpoint {
        log_id: &trusted_log.log_id,
        tree_size: target_note.tree_size,
        root_hash: target_note.log_root,
    };
    let mut verified = Vec::with_capacity(required_leaves.len());
    for leaf in required_leaves {
        let frame_bytes = leaf.canonical_frame_bytes()?;
        let leaf_digest = rfc6962_leaf_hash(&frame_bytes);
        let leaf_hash = encode_lower_hex(&leaf_digest);
        let Some((leaf_index, audit_path)) = inclusions.get(leaf_hash.as_str()) else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "transparency proof bundle is missing an inclusion proof for a required leaf",
            );
        };
        let proof = InclusionProof {
            tree_size: target_note.tree_size,
            leaf_index: *leaf_index,
            audit_path,
        };
        rfc6962_verify_inclusion(&leaf_digest, &target_cp, &proof).map_err(map_tree_refusal)?;
        verified.push(VerifiedLeafInclusion {
            log_id: trusted_log.log_id.clone(),
            leaf_hash,
            tree_size: target_note.tree_size,
            leaf_index: *leaf_index,
            included_in_witnessed: *leaf_index < witnessed_note.tree_size,
        });
    }
    Ok(verified)
}

fn check_current_against_pins(
    current_note: &C2spCheckpointNote,
    expected_seen: Option<&C2spCheckpointNote>,
    expected_wit: Option<&C2spCheckpointNote>,
) -> KeyingResult<()> {
    for anchor in [expected_seen, expected_wit].into_iter().flatten() {
        check_checkpoint_pair_equivocation(anchor, current_note)?;
    }
    if let Some(seen) = expected_seen
        && current_note.tree_size < seen.tree_size
    {
        return refuse(
            KeyingVerificationCode::Rollback,
            "transparency currentCheckpoint regressed below pinned seen treeSize",
        );
    }
    Ok(())
}

fn check_witnessed_against_pins_and_current(
    current_note: &C2spCheckpointNote,
    witnessed_note: &C2spCheckpointNote,
    expected_seen: Option<&C2spCheckpointNote>,
    expected_wit: Option<&C2spCheckpointNote>,
) -> KeyingResult<()> {
    check_checkpoint_pair_equivocation(current_note, witnessed_note)?;
    for anchor in [expected_seen, expected_wit].into_iter().flatten() {
        check_checkpoint_pair_equivocation(anchor, witnessed_note)?;
    }
    if let Some(wit) = expected_wit
        && witnessed_note.tree_size < wit.tree_size
    {
        return refuse(
            KeyingVerificationCode::Rollback,
            "transparency witnessedCheckpoint regressed below pinned witnessed treeSize",
        );
    }
    if witnessed_note.tree_size > current_note.tree_size {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency witnessedCheckpoint treeSize cannot exceed currentCheckpoint treeSize",
        );
    }
    Ok(())
}

fn verify_bundle_consistency_proofs(
    trusted_log: &TrustedTransparencyLog,
    bundle: &LogProofBundle,
    current_note: &C2spCheckpointNote,
    witnessed_note: &C2spCheckpointNote,
    expected_seen: Option<&C2spCheckpointNote>,
    expected_wit: Option<&C2spCheckpointNote>,
) -> Result<(), TransparencyProofError> {
    let lid = trusted_log.log_id.clone();
    let map_parse = |err| TransparencyProofError::from_refusal(Some(lid.clone()), err);
    let wit_nodes = parse_digest_slice(
        &bundle.witness_consistency_proof,
        MAX_CONSISTENCY_PROOF_LEN,
        "witnessConsistencyProof",
    )
    .map_err(map_parse)?;
    let client_nodes = parse_digest_slice(
        &bundle.client_consistency_proof,
        MAX_CONSISTENCY_PROOF_LEN,
        "clientConsistencyProof",
    )
    .map_err(map_parse)?;
    let client_wit_nodes = parse_digest_slice(
        &bundle.client_witness_consistency_proof,
        MAX_CONSISTENCY_PROOF_LEN,
        "clientWitnessConsistencyProof",
    )
    .map_err(map_parse)?;

    let map_cons = |err| TransparencyProofError::from_consistency_refusal(lid.clone(), err);
    verify_checkpoint_pair_consistency_digests(
        trusted_log,
        witnessed_note,
        current_note,
        &wit_nodes,
    )
    .map_err(map_cons)?;
    check_floor_consistency_digests(trusted_log, expected_seen, current_note, &client_nodes)
        .map_err(map_cons)?;
    check_floor_consistency_digests(trusted_log, expected_wit, witnessed_note, &client_wit_nodes)
        .map_err(map_cons)
}

fn verify_log_proof_bundle_detailed(
    trusted_log: &TrustedTransparencyLog,
    expected: &ExpectedLogPinAnchor,
    bundle: &LogProofBundle,
    required_leaves: &[&TransparencyLeaf],
    policy: TransparencyVerificationPolicy,
    now_unix_seconds: u64,
) -> Result<VerifiedLogProofBundle, TransparencyProofError> {
    let lid = trusted_log.log_id.clone();
    let map_other = |err| TransparencyProofError::from_refusal(Some(lid.clone()), err);
    if now_unix_seconds > MAX_TRANSPARENCY_SAFE_INT {
        return Err(map_other(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "now_unix_seconds exceeds safe integer bound",
        )));
    }
    trusted_log.validate().map_err(map_other)?;
    if bundle.log_id != trusted_log.log_id {
        return Err(map_other(KeyingRefusal::verification(
            KeyingVerificationCode::ObjectMismatch,
            "transparency log proof bundle logId does not match pinned trusted log",
        )));
    }
    let (expected_seen, expected_wit) =
        parse_expected_anchors(trusted_log, expected).map_err(map_other)?;

    // Authenticate currentCheckpoint with the log's ML-DSA-87 key and compare
    // against pins BEFORE witness quorum verification so a validly log-signed
    // fork or rollback is never masked by a missing or bad witness quorum.
    let current_note = trusted_log
        .verify_signed_checkpoint(&bundle.current_checkpoint)
        .map_err(map_other)?;
    check_current_against_pins(&current_note, expected_seen.as_ref(), expected_wit.as_ref())
        .map_err(map_other)?;

    // Authenticate witnessedCheckpoint with the log's ML-DSA-87 key and check
    // equivocation/rollback/ordering BEFORE witness quorum verification.
    let witnessed_note = trusted_log
        .verify_signed_checkpoint(&bundle.witnessed_checkpoint)
        .map_err(map_other)?;
    check_witnessed_against_pins_and_current(
        &current_note,
        &witnessed_note,
        expected_seen.as_ref(),
        expected_wit.as_ref(),
    )
    .map_err(map_other)?;

    let witnessed_note_body = witnessed_note.to_note_body().map_err(map_other)?;
    let verified_quorum = verify_witness_quorum(
        &witnessed_note_body,
        &bundle.witnessed_checkpoint.witness_cosignatures,
        &trusted_log.witnesses,
        trusted_log.required_witnesses,
        now_unix_seconds,
    )
    .map_err(map_other)?;

    verify_bundle_consistency_proofs(
        trusted_log,
        bundle,
        &current_note,
        &witnessed_note,
        expected_seen.as_ref(),
        expected_wit.as_ref(),
    )?;

    let inclusion_index = index_inclusions(&bundle.inclusions).map_err(map_other)?;
    let verified_leaves = verify_required_inclusions(
        trusted_log,
        &current_note,
        &witnessed_note,
        &inclusion_index,
        required_leaves,
        policy.require_witnessed_inclusion,
    )
    .map_err(map_other)?;

    let mut projected_queue = expected.unwitnessed_queue.clone();
    projected_queue.record(
        current_note.tree_size,
        witnessed_note.tree_size,
        now_unix_seconds,
    );
    let freshness = evaluate_transparency_freshness(
        verified_quorum.quorum_cosignature_age_seconds,
        &projected_queue,
        now_unix_seconds,
    );
    if !policy.allow_expired_freshness && !freshness.allows_online_reads() {
        return Err(map_other(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            "transparency witness freshness exceeded 24h fail-closed ceiling",
        )));
    }

    let mut sanitized_current = bundle.current_checkpoint.clone();
    sanitized_current.witness_cosignatures.clear();
    let sanitized_witnessed =
        verified_quorum.strip_unverified_cosignatures(&bundle.witnessed_checkpoint);
    Ok(VerifiedLogProofBundle {
        log_id: lid,
        current_checkpoint: sanitized_current,
        witnessed_checkpoint: sanitized_witnessed,
        verified_quorum,
        freshness,
        projected_unwitnessed_queue: projected_queue,
        verified_leaves,
    })
}

/// Verifies a single [`LogProofBundle`] against a pinned
/// [`TrustedTransparencyLog`], captured `expected` pins, required leaves, and
/// freshness `policy`.
///
/// # Errors
///
/// Refuses fail-closed on any signature, quorum, equivocation, rollback,
/// consistency, inclusion, or expired-freshness failure.
pub fn verify_log_proof_bundle(
    trusted_log: &TrustedTransparencyLog,
    expected: &ExpectedLogPinAnchor,
    bundle: &LogProofBundle,
    required_leaves: &[&TransparencyLeaf],
    policy: TransparencyVerificationPolicy,
    now_unix_seconds: u64,
) -> KeyingResult<VerifiedLogProofBundle> {
    verify_log_proof_bundle_detailed(
        trusted_log,
        expected,
        bundle,
        required_leaves,
        policy,
        now_unix_seconds,
    )
    .map_err(Into::into)
}

/// Verifies a unified multi-log Gate 3 [`TransparencyProofEnvelope`] against
/// `manifest`, returning structured [`TransparencyProofError`] attribution.
///
/// # Errors
///
/// Returns [`TransparencyProofError`] on any manifest, routing, proof, or
/// freshness failure.
pub fn verify_transparency_proof_envelope_detailed(
    manifest: &TransparencyTrustManifest,
    expected_pins: &BTreeMap<String, ExpectedLogPinAnchor>,
    envelope: &TransparencyProofEnvelope,
    required_leaves: &[TransparencyLeaf],
    required_log_ids: &[&str],
    policy: TransparencyVerificationPolicy,
    now_unix_seconds: u64,
) -> Result<VerifiedTransparencyProofEnvelope, TransparencyProofError> {
    let top_err = |err| TransparencyProofError::from_refusal(None, err);
    manifest.validate().map_err(top_err)?;
    if envelope.logs.len() > MAX_ENVELOPE_LOGS {
        return Err(top_err(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "transparency proof envelope.logs exceeds maximum log count of 64",
        )));
    }

    let mut bundles_by_log: BTreeMap<&str, &LogProofBundle> = BTreeMap::new();
    for bundle in &envelope.logs {
        let _ = manifest
            .resolve_trusted_log(&bundle.log_id)
            .map_err(|err| {
                TransparencyProofError::from_refusal(Some(bundle.log_id.clone()), err)
            })?;
        if bundles_by_log
            .insert(bundle.log_id.as_str(), bundle)
            .is_some()
        {
            return Err(TransparencyProofError::from_refusal(
                Some(bundle.log_id.clone()),
                KeyingRefusal::verification(
                    KeyingVerificationCode::DuplicateEntry,
                    "transparency proof envelope contains duplicate logId bundle",
                ),
            ));
        }
    }

    let mut leaves_by_log: BTreeMap<&str, Vec<(usize, &TransparencyLeaf)>> = BTreeMap::new();
    let mut must_present: BTreeSet<&str> = BTreeSet::new();
    for &log_id in required_log_ids {
        let resolved = manifest
            .resolve_trusted_log(log_id)
            .map_err(|err| TransparencyProofError::from_refusal(Some(log_id.to_owned()), err))?;
        let _ = must_present.insert(resolved.log_id.as_str());
    }
    for (idx, leaf) in required_leaves.iter().enumerate() {
        let authoritative = manifest.authoritative_log_for_leaf(leaf).map_err(top_err)?;
        let _ = must_present.insert(authoritative.log_id.as_str());
        leaves_by_log
            .entry(authoritative.log_id.as_str())
            .or_default()
            .push((idx, leaf));
    }
    for required_log_id in &must_present {
        if !bundles_by_log.contains_key(required_log_id) {
            return Err(TransparencyProofError::from_refusal(
                Some((*required_log_id).to_owned()),
                KeyingRefusal::verification(
                    KeyingVerificationCode::MissingDependency,
                    "transparency proof envelope is missing a required authoritative logId bundle",
                ),
            ));
        }
    }

    let default_expected = ExpectedLogPinAnchor::default();
    let mut verified_bundles = BTreeMap::new();
    let mut leaf_results: Vec<Option<VerifiedLeafInclusion>> = vec![None; required_leaves.len()];

    for (log_id, bundle) in bundles_by_log {
        let trusted_log = manifest
            .resolve_trusted_log(log_id)
            .map_err(|err| TransparencyProofError::from_refusal(Some(log_id.to_owned()), err))?;
        let expected = expected_pins.get(log_id).unwrap_or(&default_expected);
        let indexed_leaves = leaves_by_log.remove(log_id).unwrap_or_default();
        let leaf_refs: Vec<&TransparencyLeaf> =
            indexed_leaves.iter().map(|(_, leaf)| *leaf).collect();

        let verified = verify_log_proof_bundle_detailed(
            trusted_log,
            expected,
            bundle,
            &leaf_refs,
            policy,
            now_unix_seconds,
        )?;
        for ((orig_idx, _), inclusion) in indexed_leaves.into_iter().zip(&verified.verified_leaves)
        {
            if let Some(slot) = leaf_results.get_mut(orig_idx) {
                *slot = Some(inclusion.clone());
            }
        }
        let _ = verified_bundles.insert(log_id.to_owned(), verified);
    }

    let verified_leaves: Vec<VerifiedLeafInclusion> = leaf_results.into_iter().flatten().collect();
    if verified_leaves.len() != required_leaves.len() {
        return Err(top_err(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            "transparency proof envelope failed to prove every required leaf",
        )));
    }
    Ok(VerifiedTransparencyProofEnvelope {
        bundles: verified_bundles,
        verified_leaves,
    })
}

/// Verifies a unified multi-log Gate 3 [`TransparencyProofEnvelope`] against
/// `manifest`, enforcing authoritative scope-to-`logId` routing for every
/// leaf in `required_leaves` and refusing duplicate or unpinned `logId`s.
///
/// # Errors
///
/// Refuses fail-closed on manifest invalidity, unknown/duplicate/missing
/// `logId`s, cross-log leaf replay, or any per-log proof/freshness failure.
pub fn verify_transparency_proof_envelope(
    manifest: &TransparencyTrustManifest,
    expected_pins: &BTreeMap<String, ExpectedLogPinAnchor>,
    envelope: &TransparencyProofEnvelope,
    required_leaves: &[TransparencyLeaf],
    required_log_ids: &[&str],
    policy: TransparencyVerificationPolicy,
    now_unix_seconds: u64,
) -> KeyingResult<VerifiedTransparencyProofEnvelope> {
    verify_transparency_proof_envelope_detailed(
        manifest,
        expected_pins,
        envelope,
        required_leaves,
        required_log_ids,
        policy,
        now_unix_seconds,
    )
    .map_err(Into::into)
}
