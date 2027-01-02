//! Canonical transparency leaf collection for `.tlproof` v1 export.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use tearleads_core::encode_lower_hex;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::document::DocumentContentKeyBundle;
use tearleads_core::keying::document::header::WriteHeader;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::provenance::{
    MAX_PROVENANCE_INCLUSIONS, ProvenancePrincipalPolicy, ProvenanceUpdateEntry,
    ProvenanceUserIdentity,
};
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, DocumentContentHeadLeaf, DocumentContentKeyBundleLeaf,
    PrincipalPolicyHeadLeaf, TransparencyLeaf, TransparencyManifestObjectKind,
    TransparencyTrustManifest, UserDeviceStateHeadLeaf, verify_root_identity_pop,
};

use super::export_read::{read_signed, required};
use crate::sync::SyncError;

pub(super) struct CollectLeavesInput<'a> {
    pub(super) api_origin: &'a str,
    pub(super) organization_id: &'a str,
    pub(super) document_id: &'a str,
    pub(super) identities: &'a [ProvenanceUserIdentity],
    pub(super) policies: &'a [ProvenancePrincipalPolicy],
    pub(super) container_manifests: &'a [String],
    pub(super) document_manifests: &'a [String],
    pub(super) content_key_bundles: &'a BTreeMap<u64, String>,
    pub(super) updates: &'a [ProvenanceUpdateEntry],
}

fn collect_identity_leaves(
    api_origin: &str,
    identities: &[ProvenanceUserIdentity],
    leaves: &mut Vec<TransparencyLeaf>,
) -> Result<(), SyncError> {
    for id in identities {
        let key = |base64, refusal| required(decode_canonical_base64(base64), refusal);
        let root_sig = key(
            &id.root_signing_public_key,
            "invalid rootSigningPublicKey base64",
        )?;
        let root_rec = key(
            &id.root_recovery_public_key,
            "invalid rootRecoveryPublicKey base64",
        )?;
        let pop = verify_root_identity_pop(
            &id.root_identity_pop_json,
            &root_sig,
            &root_rec,
            api_origin,
            Some(&id.user_id),
        )
        .map_err(SyncError::Keying)?;
        leaves.push(pop.to_transparency_leaf());
        for link_json in &id.device_state_chain {
            leaves.push(read_signed(link_json, "deviceLink", |link| {
                let link = link.as_record().ok_or_else(|| {
                    KeyingRefusal::verification(
                        KeyingVerificationCode::InvalidShape,
                        "device link must be an object",
                    )
                })?;
                let (state, _) = UserDeviceState::normalize_signed(link.get("state"))?;
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                Ok(TransparencyLeaf::UserDeviceStateHead(
                    UserDeviceStateHeadLeaf {
                        user_id: id.user_id.clone(),
                        device_state_version: state.version as u64,
                        state_hash: encode_lower_hex(&state.hash()?),
                        key_epoch: state.key_epoch as u64,
                        prev_hash: state.prev_state_hash,
                        user_encryption_key_fingerprint: state.user_encryption_key_fingerprint,
                    },
                ))
            })?);
        }
    }
    Ok(())
}

fn collect_policy_leaves(
    policies: &[ProvenancePrincipalPolicy],
    leaves: &mut Vec<TransparencyLeaf>,
) -> Result<(), SyncError> {
    for pol in policies {
        for state_json in &pol.state_chain {
            leaves.push(read_signed(state_json, "policyState", |val| {
                let st = tearleads_core::keying::principal::PrincipalState::normalize(val)
                    .map_err(|r| {
                        KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, r.message)
                    })?;
                let prev = match st.prev_state_hash {
                    tearleads_core::keying::principal::PreviousStateHash::Hash(h) => {
                        Some(h.to_owned())
                    }
                    _ => None,
                };
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                Ok(TransparencyLeaf::PrincipalPolicyHead(
                    PrincipalPolicyHeadLeaf {
                        organization_id: pol.organization_id.clone(),
                        principal_type: pol.principal_type,
                        principal_id: pol.principal_id.clone(),
                        policy_version: st.version as u64,
                        prev_hash: prev,
                        key_epoch: st.key_epoch as u64,
                        state_hash: encode_lower_hex(&st.hash()),
                        key_fingerprint: st.key_fingerprint.to_owned(),
                    },
                ))
            })?);
        }
    }
    Ok(())
}

fn collect_manifest_leaves(
    organization_id: &str,
    container_manifests: &[String],
    document_manifests: &[String],
    leaves: &mut Vec<TransparencyLeaf>,
) -> Result<(), SyncError> {
    for (kind, list) in [
        (
            TransparencyManifestObjectKind::Container,
            container_manifests,
        ),
        (TransparencyManifestObjectKind::Document, document_manifests),
    ] {
        for raw in list {
            leaves.push(read_signed(raw, "manifestBundle", |val| {
                let rec = val.as_record().ok_or_else(|| {
                    KeyingRefusal::verification(
                        KeyingVerificationCode::InvalidShape,
                        "manifest bundle must be an object",
                    )
                })?;
                let m = tearleads_core::keying::container::access::AccessManifest::normalize(
                    rec.get("manifest"),
                )?;
                let hashed =
                    tearleads_core::keying::container::access::hash_access_manifest(m, None)?;
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                Ok(TransparencyLeaf::AccessManifestHead(
                    AccessManifestHeadLeaf {
                        object_kind: kind,
                        object_id: hashed.manifest.object_id.as_str().to_owned(),
                        organization_id: organization_id.to_owned(),
                        epoch: hashed.manifest.epoch as u64,
                        prev_hash: hashed
                            .manifest
                            .previous_manifest_hash
                            .map(ToOwned::to_owned),
                        manifest_hash: encode_lower_hex(&hashed.manifest_hash),
                    },
                ))
            })?);
        }
    }
    Ok(())
}

fn collect_document_leaves(
    organization_id: &str,
    document_id: &str,
    content_key_bundles: &BTreeMap<u64, String>,
    updates: &[ProvenanceUpdateEntry],
    leaves: &mut Vec<TransparencyLeaf>,
) -> Result<(), SyncError> {
    let mut prev_bh: Option<String> = None;
    let mut expected_epoch: u64 = 1;
    for (&epoch, raw) in content_key_bundles {
        if epoch != expected_epoch {
            return Err(SyncError::refused(
                KeyingVerificationCode::MissingDependency,
                "contentKeyBundles must form a contiguous 1..=N epoch chain for .tlproof export",
            ));
        }
        let (leaf, bh) = read_signed(raw, "contentKeyBundle", |val| {
            let b = DocumentContentKeyBundle::normalize_signed(val)?;
            let bh = encode_lower_hex(&b.hash()?);
            let leaf = TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
                document_id: document_id.to_owned(),
                organization_id: organization_id.to_owned(),
                content_key_epoch: u64::from(b.content_key_epoch),
                prev_hash: prev_bh.clone(),
                bundle_hash: bh.clone(),
                link_set_manifest_hash: b.link_set_manifest_hash.to_owned(),
                content_key_commitment: b.content_key_commitment.to_owned(),
            });
            Ok((leaf, bh))
        })?;
        leaves.push(leaf);
        prev_bh = Some(bh);
        expected_epoch = expected_epoch.saturating_add(1);
    }
    for u in updates {
        let wh_hash = read_signed(&u.write_header_json, "writeHeader", |val| {
            let h = WriteHeader::normalize(val)?;
            Ok(encode_lower_hex(&h.hash()?))
        })?;
        leaves.push(TransparencyLeaf::DocumentContentHead(
            DocumentContentHeadLeaf {
                document_id: document_id.to_owned(),
                organization_id: organization_id.to_owned(),
                sequence: u.sequence,
                prev_hash: u.content_head.prev_hash.clone(),
                write_header_hash: wh_hash,
                committed_version_vector_hash: u.content_head.committed_version_vector_hash.clone(),
            },
        ));
    }
    Ok(())
}

pub(super) fn queue_required_leaves_for_export(
    manifest: &TransparencyTrustManifest,
    input: &CollectLeavesInput<'_>,
    pending_checkpoint_logs: &mut VecDeque<String>,
    pending_inclusions: &mut VecDeque<(String, String)>,
) -> Result<(), SyncError> {
    let leaves = collect_required_leaves_for_export(input)?;
    let mut logs_needed = BTreeSet::new();
    let mut seen_pairs = BTreeSet::new();
    let mut count_by_log: BTreeMap<String, usize> = BTreeMap::new();
    for leaf in &leaves {
        let log = manifest
            .authoritative_log_for_leaf(leaf)
            .map_err(SyncError::Keying)?;
        let leaf_hash = encode_lower_hex(&leaf.leaf_hash().map_err(SyncError::Keying)?);
        logs_needed.insert(log.log_id.clone());
        if seen_pairs.insert((log.log_id.clone(), leaf_hash.clone())) {
            let count = count_by_log.entry(log.log_id.clone()).or_insert(0);
            *count = count.saturating_add(1);
            if *count > MAX_PROVENANCE_INCLUSIONS {
                return Err(SyncError::protocol(
                    "document exceeds maximum transparency inclusion count for .tlproof export",
                ));
            }
            pending_inclusions.push_back((log.log_id.clone(), leaf_hash));
        }
    }
    *pending_checkpoint_logs = logs_needed.into_iter().collect();
    Ok(())
}

fn collect_required_leaves_for_export(
    input: &CollectLeavesInput<'_>,
) -> Result<Vec<TransparencyLeaf>, SyncError> {
    let mut leaves = Vec::new();
    collect_identity_leaves(input.api_origin, input.identities, &mut leaves)?;
    collect_policy_leaves(input.policies, &mut leaves)?;
    collect_manifest_leaves(
        input.organization_id,
        input.container_manifests,
        input.document_manifests,
        &mut leaves,
    )?;
    collect_document_leaves(
        input.organization_id,
        input.document_id,
        input.content_key_bundles,
        input.updates,
        &mut leaves,
    )?;
    Ok(leaves)
}
