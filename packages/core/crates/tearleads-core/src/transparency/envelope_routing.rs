//! Scope-to-`logId` routing and bundle collection for unified multi-log Gate 3
//! [`TransparencyProofEnvelope`] verification.

use std::collections::BTreeSet;

use super::c2sp::C2spCheckpointNote;
use super::checkpoint::check_checkpoint_pair_equivocation;
use super::envelope_parse::{LogProofBundle, MAX_ENVELOPE_LOGS, TransparencyProofEnvelope};
use super::envelope_types::{
    CheckpointSlot, ConflictingCheckpointRef, TransparencyProofError, VerifiedLeafInclusion,
    map_tree_refusal,
};
use super::frame::rfc6962_leaf_hash;
use super::leaf::TransparencyLeaf;
use super::manifest::{TransparencyTrustManifest, TrustedTransparencyLog};
use super::verify::rfc6962_verify_inclusion;
use super::{Checkpoint, Digest, InclusionProof};
use crate::canonical::StringMap;
use crate::encode_lower_hex;
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};

pub(super) fn verify_required_inclusions(
    trusted_log: &TrustedTransparencyLog,
    current_note: &C2spCheckpointNote,
    witnessed_note: &C2spCheckpointNote,
    inclusions: &StringMap<(u64, Vec<Digest>)>,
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

pub(super) fn dup_notes_for<'a, 'b>(
    dup_seen_notes: &'b mut Vec<(&'a str, Vec<(ConflictingCheckpointRef, C2spCheckpointNote)>)>,
    log_id: &'a str,
) -> Option<&'b mut Vec<(ConflictingCheckpointRef, C2spCheckpointNote)>> {
    let idx = if let Some(pos) = dup_seen_notes.iter().position(|(id, _)| *id == log_id) {
        pos
    } else {
        dup_seen_notes.push((log_id, Vec::new()));
        dup_seen_notes.len() - 1
    };
    dup_seen_notes.get_mut(idx).map(|(_, list)| list)
}

pub(super) fn check_duplicate_bundle_equivocation(
    trusted_log: &TrustedTransparencyLog,
    bundle: &LogProofBundle,
    seen_notes: &mut Vec<(ConflictingCheckpointRef, C2spCheckpointNote)>,
    bundle_idx: usize,
) -> Result<(), TransparencyProofError> {
    let cur_opt = trusted_log
        .verify_checkpoint_signature_only(&bundle.current_checkpoint)
        .ok();
    let wit_opt = trusted_log
        .verify_checkpoint_signature_only(&bundle.witnessed_checkpoint)
        .ok();
    let cur_auth = cur_opt.is_some();
    let wit_auth = wit_opt.is_some();
    let candidates = [
        cur_opt.as_ref().map(|n| (CheckpointSlot::Current, n)),
        wit_opt.as_ref().map(|n| (CheckpointSlot::Witnessed, n)),
    ];
    for (slot, candidate) in candidates.into_iter().flatten() {
        let cand_ref = ConflictingCheckpointRef {
            bundle_index: bundle_idx,
            slot,
        };
        for (prev_ref, prev) in seen_notes.iter() {
            if let Err(err) = check_checkpoint_pair_equivocation(prev, candidate) {
                return Err(TransparencyProofError::from_refusal(
                    Some(trusted_log.log_id.clone()),
                    err,
                )
                .with_current_authenticated(cur_auth)
                .with_witnessed_authenticated(wit_auth)
                .with_bundle_index(bundle_idx)
                .with_conflicting_pair(*prev_ref, cand_ref));
            }
        }
    }
    if let Some(cur) = cur_opt {
        seen_notes.push((
            ConflictingCheckpointRef {
                bundle_index: bundle_idx,
                slot: CheckpointSlot::Current,
            },
            cur,
        ));
    }
    if let Some(wit) = wit_opt {
        seen_notes.push((
            ConflictingCheckpointRef {
                bundle_index: bundle_idx,
                slot: CheckpointSlot::Witnessed,
            },
            wit,
        ));
    }
    Ok(())
}

pub(super) struct EnvelopeRouting<'a> {
    pub(super) bundles: Vec<(usize, &'a str, &'a LogProofBundle)>,
    pub(super) duplicate_logs: BTreeSet<&'a str>,
    pub(super) leaves_by_log: Vec<(&'a str, Vec<(usize, &'a TransparencyLeaf)>)>,
    pub(super) first_routing_error: Option<TransparencyProofError>,
}

impl<'a> EnvelopeRouting<'a> {
    pub(super) fn leaves_for(&self, log_id: &str) -> &[(usize, &'a TransparencyLeaf)] {
        self.leaves_by_log
            .iter()
            .find(|(id, _)| *id == log_id)
            .map_or(&[], |(_, list)| list.as_slice())
    }
}

pub(super) fn collect_envelope_routing<'a>(
    manifest: &'a TransparencyTrustManifest,
    envelope: &'a TransparencyProofEnvelope,
    required_leaves: &'a [TransparencyLeaf],
    required_log_ids: &[&str],
) -> Result<EnvelopeRouting<'a>, TransparencyProofError> {
    let top_err = |err| TransparencyProofError::from_refusal(None, err);
    manifest.validate().map_err(top_err)?;
    if envelope.logs.len() > MAX_ENVELOPE_LOGS {
        return Err(top_err(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "transparency proof envelope.logs exceeds maximum log count of 64",
        )));
    }

    let mut bundles: Vec<(usize, &str, &LogProofBundle)> = Vec::with_capacity(envelope.logs.len());
    let mut seen_logs: BTreeSet<&str> = BTreeSet::new();
    let mut duplicate_logs: BTreeSet<&str> = BTreeSet::new();
    let mut first_routing_error: Option<TransparencyProofError> = None;

    for (bundle_idx, bundle) in envelope.logs.iter().enumerate() {
        match manifest.resolve_trusted_log(&bundle.log_id) {
            Ok(_) => {
                if !seen_logs.insert(bundle.log_id.as_str()) {
                    let _ = duplicate_logs.insert(bundle.log_id.as_str());
                    if first_routing_error.is_none() {
                        first_routing_error = Some(
                            TransparencyProofError::from_refusal(
                                Some(bundle.log_id.clone()),
                                KeyingRefusal::verification(
                                    KeyingVerificationCode::DuplicateEntry,
                                    "transparency proof envelope contains duplicate logId bundle",
                                ),
                            )
                            .with_bundle_index(bundle_idx),
                        );
                    }
                }
                bundles.push((bundle_idx, bundle.log_id.as_str(), bundle));
            }
            Err(err) => {
                if first_routing_error.is_none() {
                    first_routing_error = Some(
                        TransparencyProofError::from_refusal(Some(bundle.log_id.clone()), err)
                            .with_bundle_index(bundle_idx),
                    );
                }
            }
        }
    }

    let mut leaves_by_log: Vec<(&str, Vec<(usize, &TransparencyLeaf)>)> = Vec::new();
    let mut must_present: BTreeSet<&str> = BTreeSet::new();
    for &log_id in required_log_ids {
        let resolved = manifest
            .resolve_trusted_log(log_id)
            .map_err(|err| TransparencyProofError::from_refusal(Some(log_id.to_owned()), err))?;
        let _ = must_present.insert(resolved.log_id.as_str());
    }
    for (idx, leaf) in required_leaves.iter().enumerate() {
        let authoritative = manifest.authoritative_log_for_leaf(leaf).map_err(top_err)?;
        let log_id = authoritative.log_id.as_str();
        let _ = must_present.insert(log_id);
        if let Some((_, list)) = leaves_by_log.iter_mut().find(|(id, _)| *id == log_id) {
            list.push((idx, leaf));
        } else {
            leaves_by_log.push((log_id, vec![(idx, leaf)]));
        }
    }

    if first_routing_error.is_none() {
        first_routing_error = must_present.into_iter().find_map(|required_log_id| {
            (!seen_logs.contains(required_log_id)).then(|| {
                TransparencyProofError::from_refusal(
                    Some(required_log_id.to_owned()),
                    KeyingRefusal::verification(
                        KeyingVerificationCode::MissingDependency,
                        "transparency proof envelope is missing a required authoritative logId bundle",
                    ),
                )
            })
        });
    }

    Ok(EnvelopeRouting {
        bundles,
        duplicate_logs,
        leaves_by_log,
        first_routing_error,
    })
}
