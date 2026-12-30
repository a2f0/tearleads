//! Full offline `.tlproof` v1 verifier combining `tearleads-core` cryptographic
//! & strict-witnessed transparency verification with Loro CRDT replay,
//! `committedVersionVectorHash` authentication, strict `PeerClaim` signature
//! verification, earliest-span attribution, and causal predecessor extraction.

use std::collections::{BTreeMap, BTreeSet};

use loro::{
    ContainerID, ContainerType, JsonMapOp, JsonOpContent, LoroDoc, LoroValue, ValueOrContainer,
};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, VerifiedAttributionSpan, VerifiedPeerAuthor,
    apply_reduction_plan_in_memory, reduce_verified_attribution_spans,
};
use tearleads_core::keying::document::peer_claim::{
    PEER_CLAIM_METADATA_KEY_PREFIX, SignedDocumentPeerClaim, classify_peer_claim_authority,
    parse_signed_document_peer_claim, verify_document_peer_claim,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::provenance::{
    ProvenanceVerifyOptions, VerifiedCoreProvenance, VerifiedProvenanceSigner,
    VerifiedUpdateCrypto, parse_provenance_bundle, verify_provenance_bundle_crypto,
};
use tearleads_core::transparency::{
    compute_committed_version_vector_hash, parse_transparency_trust_manifest,
};

use super::report::{
    ProvenanceContributorSummary, VerifiedProvenanceBundleReport, VerifiedProvenanceUpdateReport,
};
use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
use crate::crdt::{
    decode_version_vector, get_import_blob_metadata, import_update_slice,
    list_version_vector_spans, version_vectors_equal,
};
use crate::sync::SyncError;

fn lookup_peer_claim_signer<'a>(
    signers: &'a [VerifiedProvenanceSigner],
    user_id: &str,
    device_id: &str,
    fingerprint: &str,
) -> Option<&'a VerifiedProvenanceSigner> {
    signers.iter().find(|s| {
        if s.user_id != user_id || s.key_fingerprint != fingerprint {
            return false;
        }
        if device_id == "root" {
            return s.raw_device_uuid.is_none();
        }
        let Some(raw_uuid) = s.raw_device_uuid.as_deref() else {
            return false;
        };
        if let Some(rest) = device_id.strip_prefix("device:") {
            let claimed = rest.split_once(':').map_or(rest, |(u, _)| u);
            claimed == raw_uuid
        } else {
            device_id == raw_uuid
        }
    })
}

fn verify_peer_claim_strict(
    raw: &str,
    document_id: &str,
    expected_peer_id: &str,
    signers: &[VerifiedProvenanceSigner],
) -> Result<SignedDocumentPeerClaim, SyncError> {
    let claim = parse_signed_document_peer_claim(raw).map_err(|_| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            format!("malformed PeerClaim metadata entry for peer {expected_peer_id}"),
        ))
    })?;
    let signer = lookup_peer_claim_signer(
        signers,
        &claim.payload.author_user_id,
        &claim.payload.author_device_id,
        &claim.payload.author_key_fingerprint,
    )
    .ok_or_else(|| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Unauthorized,
            format!("PeerClaim for peer {expected_peer_id} cites an unverified signer key"),
        ))
    })?;
    verify_document_peer_claim(
        &claim,
        document_id,
        expected_peer_id,
        &signer.signing_public_key,
    )
    .map_err(|err| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::SignatureMismatch,
            err.to_string(),
        ))
    })?;
    Ok(claim)
}

fn extract_and_verify_peer_claims(
    doc: &LoroDoc,
    document_id: &str,
    signers: &[VerifiedProvenanceSigner],
) -> Result<BTreeMap<String, SignedDocumentPeerClaim>, SyncError> {
    let mut verified = BTreeMap::new();
    let meta = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    let mut entries: Vec<(String, String)> = Vec::new();
    meta.for_each(|key, val| {
        if let Some(peer_id) = key.strip_prefix(PEER_CLAIM_METADATA_KEY_PREFIX)
            && let ValueOrContainer::Value(LoroValue::String(raw)) = val
        {
            entries.push((peer_id.to_owned(), raw.to_string()));
        }
    });
    for (peer_id, raw) in entries {
        let claim = verify_peer_claim_strict(&raw, document_id, &peer_id, signers)?;
        let _ = verified.insert(peer_id, claim);
    }

    // Also inspect oplog MapSet ops for any peer whose claim was overwritten or
    // deleted in LWW state, rejecting any tampered claim emitted by that peer.
    let end_vv = doc.oplog_vv();
    let empty_vv = loro::VersionVector::new();
    if let Ok(schema) = doc.export_json_updates_without_peer_compression(&empty_vv, &end_vv) {
        let meta_root = ContainerID::new_root(DOCUMENT_METADATA_MAP_KEY, ContainerType::Map);
        for change in &schema.changes {
            let change_peer = change.id.peer.to_string();
            let expected_key = format!("{PEER_CLAIM_METADATA_KEY_PREFIX}{change_peer}");
            for op in &change.ops {
                if op.container != meta_root {
                    continue;
                }
                if let JsonOpContent::Map(JsonMapOp::Insert {
                    key,
                    value: LoroValue::String(raw),
                }) = &op.content
                    && key.as_str() == expected_key
                {
                    let claim = verify_peer_claim_strict(raw, document_id, &change_peer, signers)?;
                    verified.entry(change_peer.clone()).or_insert(claim);
                }
            }
        }
    }
    Ok(verified)
}

struct ReplayedUpdateInfo {
    spans: Vec<(String, i32, i32)>,
    causal_dependency_update_ids: Vec<String>,
}

fn verify_update_blob_and_cvv(
    doc: &LoroDoc,
    organization_id: &str,
    document_id: &str,
    upd: &VerifiedUpdateCrypto,
    frontier: &mut BTreeMap<String, u32>,
) -> Result<(), SyncError> {
    let blob_meta = get_import_blob_metadata(&upd.plaintext_bytes).map_err(|err| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            format!(
                "Loro blob metadata decode failed for {}: {err}",
                upd.update_id
            ),
        ))
    })?;
    let bounds_ok = version_vectors_equal(
        Some(&blob_meta.partial_start_version_vector),
        Some(&upd.partial_start_version_vector),
    )
    .unwrap_or(false)
        && version_vectors_equal(
            Some(&blob_meta.partial_end_version_vector),
            Some(&upd.partial_end_version_vector),
        )
        .unwrap_or(false)
        && version_vectors_equal(
            Some(&blob_meta.dependency_version_vector),
            Some(&upd.dependency_version_vector),
        )
        .unwrap_or(false);
    if !bounds_ok {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            format!(
                "decoded Loro update version vectors disagree with signed WriteHeader bounds for {}",
                upd.update_id
            ),
        )));
    }
    import_update_slice(doc, &upd.plaintext_bytes).map_err(|err| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            format!("Loro replay failed for {}: {err}", upd.update_id),
        ))
    })?;
    let end_vv = decode_version_vector(Some(&upd.partial_end_version_vector)).map_err(|err| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            format!("invalid partialEndVersionVector: {err}"),
        ))
    })?;
    for (&peer, &counter) in end_vv.iter() {
        if counter > 0 {
            let c_u32 = u32::try_from(counter).unwrap_or(0);
            let entry = frontier.entry(peer.to_string()).or_insert(0);
            if c_u32 > *entry {
                *entry = c_u32;
            }
        }
    }
    let frontier_refs: Vec<(&str, u32)> = frontier.iter().map(|(p, &c)| (p.as_str(), c)).collect();
    let computed_cvv_hash =
        compute_committed_version_vector_hash(organization_id, document_id, &frontier_refs)
            .map_err(SyncError::Keying)?;
    if computed_cvv_hash != upd.content_head.committed_version_vector_hash {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            format!(
                "replayed cumulative version vector hash disagrees with witnessed document_content_head for {}",
                upd.update_id
            ),
        )));
    }
    Ok(())
}

fn replay_updates_and_verify_loro(
    core: &VerifiedCoreProvenance,
) -> Result<(LoroDoc, Vec<ReplayedUpdateInfo>), SyncError> {
    let doc = LoroDoc::new();
    let mut frontier: BTreeMap<String, u32> = BTreeMap::new();
    let mut delivered_by_peer: BTreeMap<String, Vec<(i32, i32, String)>> = BTreeMap::new();
    let mut replayed = Vec::with_capacity(core.updates.len());

    for upd in &core.updates {
        verify_update_blob_and_cvv(
            &doc,
            &core.organization_id,
            &core.document_id,
            upd,
            &mut frontier,
        )?;

        let dep_vv =
            decode_version_vector(Some(&upd.dependency_version_vector)).map_err(|err| {
                SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    format!("invalid dependencyVersionVector: {err}"),
                ))
            })?;
        let mut dep_ids = BTreeSet::new();
        for (&peer, &dep_end) in dep_vv.iter() {
            if dep_end <= 0 {
                continue;
            }
            let target_counter = dep_end - 1;
            if let Some(ranges) = delivered_by_peer.get(&peer.to_string()) {
                for (s, e, prev_uid) in ranges {
                    if target_counter >= *s && target_counter < *e {
                        dep_ids.insert(prev_uid.clone());
                    }
                }
            }
        }

        let raw_spans = list_version_vector_spans(
            &upd.partial_start_version_vector,
            &upd.partial_end_version_vector,
        )
        .map_err(|err| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                format!("failed to compute update spans: {err}"),
            ))
        })?;
        let mut spans = Vec::with_capacity(raw_spans.len());
        for sp in raw_spans {
            delivered_by_peer
                .entry(sp.peer_id.clone())
                .or_default()
                .push((sp.start_counter, sp.end_counter, upd.update_id.clone()));
            spans.push((sp.peer_id, sp.start_counter, sp.end_counter));
        }

        replayed.push(ReplayedUpdateInfo {
            spans,
            causal_dependency_update_ids: dep_ids.into_iter().collect(),
        });
    }

    Ok((doc, replayed))
}

fn summarize_contributors(spans: &[VerifiedAttributionSpan]) -> Vec<ProvenanceContributorSummary> {
    let mut by_writer: BTreeMap<(String, String), (BTreeSet<String>, usize, i64)> = BTreeMap::new();
    for s in spans {
        let entry = by_writer
            .entry((s.writer_user_id.clone(), s.writer_key_fingerprint.clone()))
            .or_insert_with(|| (BTreeSet::new(), 0, 0));
        if !s.author_user_id.is_empty() {
            entry.0.insert(s.author_user_id.clone());
        }
        entry.1 = entry.1.saturating_add(1);
        entry.2 = entry
            .2
            .saturating_add(i64::from(s.end_counter.saturating_sub(s.start_counter)));
    }
    by_writer
        .into_iter()
        .map(
            |((writer_user_id, writer_key_fingerprint), (authors, span_count, op_count))| {
                ProvenanceContributorSummary {
                    writer_user_id,
                    writer_key_fingerprint,
                    author_user_ids: authors.into_iter().collect(),
                    span_count,
                    op_count,
                }
            },
        )
        .collect()
}

fn build_update_report_pair(
    upd: &VerifiedUpdateCrypto,
    rep: ReplayedUpdateInfo,
    peer_claims: &BTreeMap<String, SignedDocumentPeerClaim>,
) -> (IncomingAttributionUpdate, VerifiedProvenanceUpdateReport) {
    let inc_spans = rep
        .spans
        .into_iter()
        .map(|(peer_id, start_counter, end_counter)| {
            let peer_author = peer_claims.get(&peer_id).map(|claim| {
                let is_authored = classify_peer_claim_authority(
                    claim,
                    &upd.writer_user_id,
                    &upd.writer_device_id,
                    &upd.writer_key_fingerprint,
                );
                VerifiedPeerAuthor {
                    author_user_id: claim.payload.author_user_id.clone(),
                    author_device_id: claim.payload.author_device_id.clone(),
                    author_key_fingerprint: claim.payload.author_key_fingerprint.clone(),
                    authority_kind: if is_authored {
                        AttributionAuthorityKind::Authored
                    } else {
                        AttributionAuthorityKind::Relayed
                    },
                }
            });
            IncomingAttributionSpan {
                peer_id,
                start_counter,
                end_counter,
                peer_author,
            }
        })
        .collect();
    let incoming = IncomingAttributionUpdate {
        update_id: upd.update_id.clone(),
        writer_user_id: upd.writer_user_id.clone(),
        writer_device_id: upd.writer_device_id.clone(),
        writer_key_fingerprint: upd.writer_key_fingerprint.clone(),
        authority_kind: AttributionAuthorityKind::Direct,
        signed_at: upd.signed_at.clone(),
        server_created_at: upd.created_at.clone(),
        transparency: TransparencyProofCoords {
            log_id: Some(upd.transparency_log_id.clone()),
            tree_size: i64::try_from(upd.transparency_tree_size).ok(),
            leaf_index: i64::try_from(upd.transparency_leaf_index).ok(),
        },
        spans: inc_spans,
    };
    let report = VerifiedProvenanceUpdateReport {
        update_id: upd.update_id.clone(),
        sequence: upd.sequence,
        created_at: upd.created_at.clone(),
        signed_at: upd.signed_at.clone(),
        writer_user_id: upd.writer_user_id.clone(),
        writer_device_id: upd.writer_device_id.clone(),
        writer_device_label: upd.writer_device_label.clone(),
        writer_key_fingerprint: upd.writer_key_fingerprint.clone(),
        write_header_hash: upd.write_header_hash.clone(),
        content_key_epoch: upd.content_key_epoch,
        transparency_log_id: upd.transparency_log_id.clone(),
        transparency_tree_size: upd.transparency_tree_size,
        transparency_leaf_index: upd.transparency_leaf_index,
        witnessed_upper_bound_unix_seconds: upd.witnessed_upper_bound_unix_seconds,
        causal_dependency_update_ids: rep.causal_dependency_update_ids,
    };
    (incoming, report)
}

/// Cryptographically verifies a `.tlproof` v1 provenance bundle completely
/// offline (zero network, keychain, or SQLite required).
///
/// # Errors
/// Returns [`SyncError::Keying`] or [`SyncError::Protocol`] on any tampered
/// artifact, unauthorized/revoked signer, forged `PeerClaim`, Loro replay
/// mismatch, unwitnessed leaf, or invalid witness quorum.
pub fn verify_provenance_bundle_offline(
    bundle_json: &str,
    trust_manifest_json: Option<&str>,
    now_unix_seconds: Option<u64>,
    allow_expired_freshness: bool,
) -> Result<VerifiedProvenanceBundleReport, SyncError> {
    let bundle = parse_provenance_bundle(bundle_json).map_err(SyncError::Keying)?;
    let (trust_manifest, used_embedded_trust_manifest) = if let Some(raw) = trust_manifest_json {
        (
            parse_transparency_trust_manifest(raw).map_err(SyncError::Keying)?,
            false,
        )
    } else {
        let embedded = bundle.trust_manifest.clone().ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "no trust manifest provided and provenance bundle has no embedded trustManifest",
            ))
        })?;
        (embedded, true)
    };
    let options = ProvenanceVerifyOptions {
        now_unix_seconds,
        allow_expired_freshness,
    };
    let core = verify_provenance_bundle_crypto(&bundle, &trust_manifest, &options)
        .map_err(SyncError::Keying)?;
    let (doc, replayed) = replay_updates_and_verify_loro(&core)?;
    let peer_claims = extract_and_verify_peer_claims(&doc, &core.document_id, &core.signers)?;

    let mut incoming = Vec::with_capacity(core.updates.len());
    let mut update_reports = Vec::with_capacity(core.updates.len());
    for (upd, rep) in core.updates.iter().zip(replayed) {
        let (inc, urep) = build_update_report_pair(upd, rep, &peer_claims);
        incoming.push(inc);
        update_reports.push(urep);
    }

    let plan = reduce_verified_attribution_spans(&[], &incoming);
    let spans = apply_reduction_plan_in_memory(&[], &plan);
    let contributors = summarize_contributors(&spans);
    let oplog_vv = doc.oplog_vv();
    let replayed_peer_count = oplog_vv.len();
    let replayed_op_count: i64 = oplog_vv.values().map(|&c| i64::from(c)).sum();

    Ok(VerifiedProvenanceBundleReport {
        document_id: core.document_id,
        organization_id: core.organization_id,
        api_origin: core.api_origin,
        exported_at: core.exported_at,
        used_embedded_trust_manifest,
        verified_leaf_count: core.verified_leaf_count,
        replayed_peer_count,
        replayed_op_count,
        logs: core.logs,
        historical_checkpoints: core.historical_checkpoints,
        updates: update_reports,
        spans,
        contributors,
    })
}
