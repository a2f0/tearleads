//! Cryptographic and strict-witnessed transparency verifier for `.tlproof` v1
//! bundles (`tearleads-core`, pure Sans-I/O).

use std::collections::BTreeMap;

use tearleads_proto::v1 as proto;

use super::bundle::{
    MAX_PROVENANCE_INCLUSIONS, ProvenanceBundle, ProvenanceUpdateEntry, ProvenanceVerifyOptions,
    VerifiedCoreProvenance, VerifiedHistoricalCheckpoint, VerifiedProvenanceLogSummary,
    VerifiedUpdateCrypto,
};
use super::verify_artifacts::{VerifiedBundleArtifacts, verify_bundle_artifacts};
use super::verify_identities::{compute_keyed_plaintext_hash, verify_obligations};
use crate::canonical::KeyingHashDomain;
use crate::encode_lower_hex;
use crate::keying::base64::decode_canonical_base64;
use crate::keying::document::header::WriteHeader;
use crate::keying::enums::ContentObjectKind;
use crate::keying::{
    Draft, JsString, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    decode_canonical_signature, domain_hash, read_artifact, refuse,
};
use crate::transparency::{
    DocumentContentHeadLeaf, ExpectedLogPinAnchor, TransparencyLeaf, TransparencyTrustManifest,
    TransparencyVerificationPolicy, verify_bridge_consistency,
    verify_transparency_proof_envelope_detailed_with_cap,
};

const MAX_PLAINTEXT_UPDATE_BYTES: usize = 4 * 1024 * 1024;

fn compute_metadata_hash(document_id: &str, entry: &ProvenanceUpdateEntry) -> KeyingResult<String> {
    let draft = Draft::object([
        (
            "dependencyVersionVector",
            entry.dependency_version_vector.as_str().into(),
        ),
        ("documentId", document_id.into()),
        (
            "partialEndVersionVector",
            entry.partial_end_version_vector.as_str().into(),
        ),
        (
            "partialStartVersionVector",
            entry.partial_start_version_vector.as_str().into(),
        ),
        ("plaintextHash", entry.plaintext_hash.as_str().into()),
        ("recordKind", "loro_update".into()),
        ("updateId", entry.update_id.as_str().into()),
        ("version", 1.0_f64.into()),
    ]);
    let digest = domain_hash(KeyingHashDomain::DocumentContentRecordMetadata, draft)?;
    Ok(encode_lower_hex(&digest))
}

struct VerifiedHeaderFields {
    write_header_hash: String,
    writer_user_id: String,
    writer_device_id: String,
    writer_key_fingerprint: String,
    signed_at: String,
    content_key_epoch: u64,
}

fn check_header_manifest_citations(
    h: &WriteHeader<'_>,
    artifacts: &VerifiedBundleArtifacts,
) -> KeyingResult<()> {
    if !artifacts
        .document_manifest_hashes
        .contains(h.access_manifest_hash)
    {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "write header cites an unverified document accessManifestHash",
        );
    }
    for dep in &h.dependency_manifest_hashes {
        if !artifacts.all_manifest_hashes.contains(*dep) {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "write header cites a dependencyManifestHash absent from verified manifests",
            );
        }
    }
    Ok(())
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn verify_update_write_header(
    bundle: &ProvenanceBundle,
    artifacts: &VerifiedBundleArtifacts,
    entry: &ProvenanceUpdateEntry,
    plaintext_bytes: &[u8],
) -> KeyingResult<VerifiedHeaderFields> {
    let expected_metadata_hash = compute_metadata_hash(&bundle.document_id, entry)?;
    let art = proto::ArtifactJson {
        json: entry.write_header_json.clone(),
        notes: Vec::new(),
    };
    let mut obligations = Obligations::new();
    let parsed = read_artifact(Some(&art), "writeHeader", |val| {
        let h = WriteHeader::normalize(val)?;
        h.assert_nonce_domain_hash()?;
        if h.object_kind != ContentObjectKind::Document
            || h.object_id.as_str() != bundle.document_id
            || h.organization_id.as_str() != bundle.organization_id
        {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "write header object scope does not match provenance bundle document",
            );
        }
        if h.metadata_hash != expected_metadata_hash {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "write header metadataHash does not match update record metadata",
            );
        }
        check_header_manifest_citations(&h, artifacts)?;
        let epoch_u64 = h.content_key_epoch as u64;
        let Some(epoch_info) = artifacts.content_key_epochs.get(&epoch_u64) else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "write header cites an unverified contentKeyEpoch (missing SignedDocumentContentKeyBundle)",
            );
        };
        let Some(ref epoch_dek) = epoch_info.dek else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "provenance bundle missing unwrapped contentKey for update contentKeyEpoch",
            );
        };
        if compute_keyed_plaintext_hash(
            epoch_dek,
            &bundle.organization_id,
            &bundle.document_id,
            epoch_u64,
            &entry.update_id,
            plaintext_bytes,
        )? != entry.plaintext_hash
        {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "provenance update plaintextHash does not match keyed HMAC of Loro bytes",
            );
        }
        let signer = artifacts.signers.resolve_authorized_signer(
            h.writer_user_id.as_str(),
            h.writer_device_id,
            h.writer_key_fingerprint,
        )?;
        let sig = h
            .signature
            .and_then(JsString::well_formed)
            .and_then(decode_canonical_signature)
            .ok_or_else(|| {
                KeyingRefusal::verification(
                    KeyingVerificationCode::SignatureMismatch,
                    "write header signature invalid",
                )
            })?;
        obligations.require(
            sig,
            h.signing_bytes()?,
            &signer.signing_public_key,
            KeyingRefusal::verification(
                KeyingVerificationCode::SignatureMismatch,
                "write header ML-DSA-87 signature verification failed",
            ),
        );
        Ok(VerifiedHeaderFields {
            write_header_hash: encode_lower_hex(&h.hash()?),
            writer_user_id: h.writer_user_id.as_str().to_owned(),
            writer_device_id: h.writer_device_id.to_owned(),
            writer_key_fingerprint: h.writer_key_fingerprint.to_owned(),
            signed_at: h.signed_at.to_owned(),
            content_key_epoch: epoch_u64,
        })
    })
    .map_err(|err| {
        KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, err.to_string())
    })??;
    verify_obligations(&obligations)?;
    Ok(parsed)
}

fn verify_one_update(
    bundle: &ProvenanceBundle,
    artifacts: &VerifiedBundleArtifacts,
    entry: &ProvenanceUpdateEntry,
    expected_prev_hash: Option<&str>,
) -> KeyingResult<(VerifiedUpdateCrypto, TransparencyLeaf)> {
    if entry.content_head.sequence != entry.sequence {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "provenance update contentHead.sequence does not match update sequence",
        );
    }
    if entry.content_head.prev_hash.as_deref() != expected_prev_hash {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            "provenance update contentHead.prevHash does not chain from previous writeHeaderHash",
        );
    }
    let plaintext_bytes = decode_canonical_base64(&entry.plaintext_base64).ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "provenance update plaintextBase64 is not canonical base64",
        )
    })?;
    if plaintext_bytes.len() > MAX_PLAINTEXT_UPDATE_BYTES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "provenance update plaintext exceeds maximum byte limit",
        );
    }
    let hdr = verify_update_write_header(bundle, artifacts, entry, &plaintext_bytes)?;
    let leaf = TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
        document_id: bundle.document_id.clone(),
        organization_id: bundle.organization_id.clone(),
        sequence: entry.sequence,
        prev_hash: entry.content_head.prev_hash.clone(),
        write_header_hash: hdr.write_header_hash.clone(),
        committed_version_vector_hash: entry.content_head.committed_version_vector_hash.clone(),
    });
    let crypto = VerifiedUpdateCrypto {
        update_id: entry.update_id.clone(),
        sequence: entry.sequence,
        created_at: entry.created_at.clone(),
        plaintext_bytes,
        plaintext_hash: entry.plaintext_hash.clone(),
        partial_start_version_vector: entry.partial_start_version_vector.clone(),
        partial_end_version_vector: entry.partial_end_version_vector.clone(),
        dependency_version_vector: entry.dependency_version_vector.clone(),
        write_header_hash: hdr.write_header_hash,
        writer_user_id: hdr.writer_user_id,
        writer_device_id: hdr.writer_device_id,
        writer_key_fingerprint: hdr.writer_key_fingerprint,
        signed_at: hdr.signed_at,
        content_key_epoch: hdr.content_key_epoch,
        content_head: entry.content_head.clone(),
        transparency_log_id: String::new(),
        transparency_tree_size: 0,
        transparency_leaf_index: 0,
        witnessed_upper_bound_unix_seconds: 0,
    };
    Ok((crypto, leaf))
}

fn find_trusted_log<'a>(
    manifest: &'a TransparencyTrustManifest,
    log_id: &str,
) -> Option<&'a crate::transparency::TrustedTransparencyLog> {
    if manifest.global_log.log_id == log_id {
        return Some(&manifest.global_log);
    }
    manifest
        .org_shards
        .values()
        .find(|log| log.log_id == log_id)
}

fn effective_verification_now(
    bundle: &ProvenanceBundle,
    options: &ProvenanceVerifyOptions,
) -> KeyingResult<u64> {
    if let Some(now) = options.now_unix_seconds {
        return Ok(now);
    }
    if !options.allow_expired_freshness {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "nowUnixSeconds is required when allowExpiredFreshness is false",
        );
    }
    let mut max_ts = 0_u64;
    for log in &bundle.transparency_proof.logs {
        for cosig in &log.witnessed_checkpoint.witness_cosignatures {
            max_ts = max_ts.max(cosig.timestamp_unix_seconds);
        }
    }
    for hist in &bundle.historical_checkpoints {
        for cosig in &hist.checkpoint.witness_cosignatures {
            max_ts = max_ts.max(cosig.timestamp_unix_seconds);
        }
    }
    if max_ts == 0 {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "provenance bundle contains no witness cosignatures to establish verification time",
        );
    }
    Ok(max_ts)
}

fn verify_historical_checkpoints(
    bundle: &ProvenanceBundle,
    trust_manifest: &TransparencyTrustManifest,
    verified_tp: &crate::transparency::VerifiedTransparencyProofEnvelope,
    now_unix_seconds: u64,
) -> KeyingResult<Vec<VerifiedHistoricalCheckpoint>> {
    let mut verified_historical = Vec::with_capacity(bundle.historical_checkpoints.len());
    for hist in &bundle.historical_checkpoints {
        let Some(main_bundle) = verified_tp.bundles.get(&hist.log_id) else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "historical checkpoint references a logId absent from verified transparencyProof",
            );
        };
        let trusted_log = find_trusted_log(trust_manifest, &hist.log_id).ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::Unauthorized,
                "historical checkpoint logId is not pinned in trust manifest",
            )
        })?;
        let (hist_note, quorum) =
            trusted_log.verify_witnessed_checkpoint(&hist.checkpoint, now_unix_seconds)?;
        verify_bridge_consistency(
            trusted_log,
            &hist_note,
            &main_bundle.verified_quorum.note,
            &hist.consistency_proof,
        )?;
        let witnessed_upper_bound_unix_seconds =
            quorum.honest_upper_bound_unix_seconds(trusted_log.max_colluding_faults)?;
        verified_historical.push(VerifiedHistoricalCheckpoint {
            log_id: hist.log_id.clone(),
            tree_size: hist.checkpoint.unsigned.tree_size,
            quorum_timestamp_unix_seconds: quorum.quorum_timestamp_unix_seconds,
            witnessed_upper_bound_unix_seconds,
        });
    }
    Ok(verified_historical)
}

fn attach_verified_update_coords(
    verified_updates: &mut [VerifiedUpdateCrypto],
    update_leaf_start: usize,
    verified_tp: &crate::transparency::VerifiedTransparencyProofEnvelope,
    main_upper_bounds: &BTreeMap<String, u64>,
    verified_historical: &[VerifiedHistoricalCheckpoint],
) -> KeyingResult<()> {
    for (idx, upd) in verified_updates.iter_mut().enumerate() {
        let inc = verified_tp
            .verified_leaves
            .get(update_leaf_start + idx)
            .ok_or_else(|| {
                KeyingRefusal::verification(
                    KeyingVerificationCode::MissingDependency,
                    "missing verified transparency inclusion for document_content_head",
                )
            })?;
        if !inc.included_in_witnessed {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "document_content_head leaf is not included in witnessedCheckpoint",
            );
        }
        let main_bundle = verified_tp.bundles.get(&inc.log_id).ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "verified leaf logId missing from verified envelope bundles",
            )
        })?;
        let mut upper_bound = *main_upper_bounds.get(&inc.log_id).ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "verified leaf logId missing honest witnessed upper bound",
            )
        })?;
        for hist in verified_historical {
            if hist.log_id == inc.log_id && inc.leaf_index < hist.tree_size {
                upper_bound = upper_bound.min(hist.witnessed_upper_bound_unix_seconds);
            }
        }
        upd.transparency_log_id.clone_from(&inc.log_id);
        upd.transparency_tree_size = main_bundle.witnessed_checkpoint.unsigned.tree_size;
        upd.transparency_leaf_index = inc.leaf_index;
        upd.witnessed_upper_bound_unix_seconds = upper_bound;
    }
    Ok(())
}

/// Cryptographically verifies all identities, device chains, policies, access
/// manifests, content-key bundles, updates, `WriteHeader` signatures, and
/// strict-witnessed transparency inclusion & historical consistency proofs in
/// `bundle` against the caller's pinned `trust_manifest`.
///
/// # Errors
///
/// Refuses fail-closed on any tampered artifact, unauthorized/revoked signer,
/// missing/unwitnessed inclusion proof, invalid witness quorum, or broken
/// `document_content_head` lineage.
pub fn verify_provenance_bundle_crypto(
    bundle: &ProvenanceBundle,
    trust_manifest: &TransparencyTrustManifest,
    options: &ProvenanceVerifyOptions,
) -> KeyingResult<VerifiedCoreProvenance> {
    trust_manifest.validate()?;
    let mut artifacts = verify_bundle_artifacts(bundle)?;

    let mut verified_updates = Vec::with_capacity(bundle.updates.len());
    let update_leaf_start = artifacts.leaves.len();
    let (mut prev_seq, mut prev_header_hash) = (0_u64, None::<String>);
    for entry in &bundle.updates {
        if entry.sequence <= prev_seq {
            return refuse(
                KeyingVerificationCode::Rollback,
                "provenance bundle updates must be strictly ordered by ascending sequence",
            );
        }
        let (verified, leaf) =
            verify_one_update(bundle, &artifacts, entry, prev_header_hash.as_deref())?;
        prev_seq = entry.sequence;
        prev_header_hash = Some(verified.write_header_hash.clone());
        verified_updates.push(verified);
        artifacts.leaves.push(leaf);
    }

    let now_unix_seconds = effective_verification_now(bundle, options)?;
    let policy = TransparencyVerificationPolicy {
        require_witnessed_inclusion: true,
        allow_expired_freshness: options.allow_expired_freshness,
    };
    let expected_pins: BTreeMap<String, ExpectedLogPinAnchor> = bundle
        .transparency_proof
        .logs
        .iter()
        .map(|log| (log.log_id.clone(), ExpectedLogPinAnchor::default()))
        .collect();
    let verified_tp = verify_transparency_proof_envelope_detailed_with_cap(
        trust_manifest,
        &expected_pins,
        &bundle.transparency_proof,
        &artifacts.leaves,
        &[],
        (policy, MAX_PROVENANCE_INCLUSIONS),
        now_unix_seconds,
    )
    .map_err(|err| err.refusal)?;

    let mut main_upper_bounds = BTreeMap::new();
    let mut logs = Vec::with_capacity(verified_tp.bundles.len());
    for b in verified_tp.bundles.values() {
        let trusted_log = find_trusted_log(trust_manifest, &b.log_id).ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::Unauthorized,
                "verified bundle logId is not pinned in trust manifest",
            )
        })?;
        let witnessed_upper_bound_unix_seconds = b
            .verified_quorum
            .honest_upper_bound_unix_seconds(trusted_log.max_colluding_faults)?;
        main_upper_bounds.insert(b.log_id.clone(), witnessed_upper_bound_unix_seconds);
        logs.push(VerifiedProvenanceLogSummary {
            log_id: b.log_id.clone(),
            witnessed_tree_size: b.witnessed_checkpoint.unsigned.tree_size,
            witnessed_log_root: b.witnessed_checkpoint.unsigned.log_root.clone(),
            quorum_timestamp_unix_seconds: b.verified_quorum.quorum_timestamp_unix_seconds,
            witnessed_upper_bound_unix_seconds,
            required_witnesses: b.verified_quorum.required_witnesses,
            verified_witness_ids: b
                .verified_quorum
                .verified_witnesses
                .iter()
                .map(|w| w.witness_id.clone())
                .collect(),
            verified_leaf_count: b.verified_leaves.len(),
        });
    }

    let verified_historical =
        verify_historical_checkpoints(bundle, trust_manifest, &verified_tp, now_unix_seconds)?;
    attach_verified_update_coords(
        &mut verified_updates,
        update_leaf_start,
        &verified_tp,
        &main_upper_bounds,
        &verified_historical,
    )?;

    Ok(VerifiedCoreProvenance {
        document_id: bundle.document_id.clone(),
        organization_id: bundle.organization_id.clone(),
        api_origin: bundle.api_origin.clone(),
        exported_at: bundle.exported_at.clone(),
        signers: artifacts.signers.into_signers(),
        updates: verified_updates,
        logs,
        historical_checkpoints: verified_historical,
        verified_leaf_count: verified_tp.verified_leaves.len(),
    })
}
