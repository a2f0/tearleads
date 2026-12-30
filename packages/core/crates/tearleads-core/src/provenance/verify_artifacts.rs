//! Cryptographic verification of `PrincipalPolicyState` chains,
//! `AccessManifest` bundles, and `SignedDocumentContentKeyBundle` artifacts
//! inside `.tlproof` v1 bundles.

use std::collections::{BTreeMap, BTreeSet};

use zeroize::Zeroizing;

use super::bundle::{ProvenanceBundle, ProvenancePrincipalPolicy};
use super::verify_identities::{
    VerifiedSignerIndex, artifact, derive_document_content_key_commitment, f64_to_pos_u64,
    read_core_err, verify_obligations, verify_one_identity,
};
use crate::canonical::parse_canonical_json_within;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::base64::decode_canonical_base64_of_length;
use crate::keying::container::access::{
    AccessEventBody, AccessManifest, hash_access_manifest, verify_signed_access_event,
};
use crate::keying::document::DocumentContentKeyBundle;
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::principal::{PreviousStateHash, verify_signed_principal_state};
use crate::keying::{
    JsString, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    decode_canonical_signature, read_artifact, refuse,
};
use crate::transparency::{
    AccessManifestHeadLeaf, DocumentContentKeyBundleLeaf, PrincipalPolicyHeadLeaf,
    TransparencyLeaf, TransparencyManifestObjectKind,
};

pub(super) struct VerifiedContentKeyEpoch {
    pub(super) content_key_epoch: u64,
    pub(super) content_key_commitment: String,
    pub(super) link_set_manifest_hash: String,
    pub(super) bundle_hash: String,
    pub(super) dek: Option<Zeroizing<[u8; 32]>>,
}

type PrincipalHeadTuple = (String, &'static str, String, u64, u64, String, String);

fn inv_shape(msg: impl Into<String>) -> KeyingRefusal {
    KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, msg)
}

fn verify_policies(
    policies: &[ProvenancePrincipalPolicy],
    index: &VerifiedSignerIndex,
    leaves: &mut Vec<TransparencyLeaf>,
) -> KeyingResult<BTreeSet<PrincipalHeadTuple>> {
    let mut verified_heads = BTreeSet::new();
    for pol in policies {
        if pol.state_chain.is_empty() {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "principal policy stateChain must not be empty",
            );
        }
        let mut prev_state_hash: Option<String> = None;
        let mut prev_version: u64 = 0;
        for state_json in &pol.state_chain {
            let parsed = parse_canonical_json_within(state_json, MAX_KEYING_ARTIFACT_VALUES)?;
            let obj = parsed
                .as_object()
                .ok_or_else(|| inv_shape("principal policy state must be an object"))?;
            let (signer_uid, signer_dev, signer_fp) = extract_signer_triplet_field(
                obj,
                "signerUserKeyFingerprint",
                "principal policy state",
            )?;
            let signer = index.resolve_authorized_signer(&signer_uid, &signer_dev, &signer_fp)?;
            let art = artifact(state_json);
            let mut obligations = Obligations::new();
            let (version, key_epoch, state_hash, key_fp, prev_hash) =
                read_artifact(Some(&art), "principalPolicyState", |val| {
                    let st = verify_signed_principal_state(
                        val,
                        &signer.signing_public_key,
                        &mut obligations,
                    )?;
                    if st.principal_type != pol.principal_type.as_str()
                        || st.principal_id != pol.principal_id
                    {
                        return refuse(
                            KeyingVerificationCode::ObjectMismatch,
                            "principal policy state principal does not match chain header",
                        );
                    }
                    let ver = f64_to_pos_u64(st.version, "policyVersion")?;
                    let ep = f64_to_pos_u64(st.key_epoch, "keyEpoch")?;
                    let sh = encode_lower_hex(&st.hash());
                    let prev = match st.prev_state_hash {
                        PreviousStateHash::Hash(h) => Some(h.to_owned()),
                        PreviousStateHash::Absent | PreviousStateHash::None => None,
                    };
                    Ok((ver, ep, sh, st.key_fingerprint.to_owned(), prev))
                })
                .map_err(|err| read_core_err(&err))??;
            verify_obligations(&obligations)?;
            if prev_version == 0 {
                if version != 1 || prev_hash.is_some() {
                    return refuse(
                        KeyingVerificationCode::StalePredecessor,
                        "principal policy stateChain must begin at genesis version 1",
                    );
                }
            } else if version != prev_version.saturating_add(1) {
                return refuse(
                    KeyingVerificationCode::StalePredecessor,
                    "principal policy state version must increment by 1",
                );
            }
            if prev_state_hash.is_some() && prev_hash != prev_state_hash {
                return refuse(
                    KeyingVerificationCode::StalePredecessor,
                    "principal policy state prevStateHash does not chain",
                );
            }
            verified_heads.insert((
                pol.organization_id.clone(),
                pol.principal_type.as_str(),
                pol.principal_id.clone(),
                version,
                key_epoch,
                state_hash.clone(),
                key_fp.clone(),
            ));
            leaves.push(TransparencyLeaf::PrincipalPolicyHead(
                PrincipalPolicyHeadLeaf {
                    organization_id: pol.organization_id.clone(),
                    principal_type: pol.principal_type,
                    principal_id: pol.principal_id.clone(),
                    policy_version: version,
                    prev_hash,
                    key_epoch,
                    state_hash: state_hash.clone(),
                    key_fingerprint: key_fp,
                },
            ));
            prev_version = version;
            prev_state_hash = Some(state_hash);
        }
    }
    Ok(verified_heads)
}

fn extract_signer_triplet_field(
    obj: &crate::canonical::CanonicalObject<'_>,
    fp_key: &str,
    label: &str,
) -> KeyingResult<(String, String, String)> {
    let field = |k: &str| {
        obj.get(k)
            .and_then(crate::canonical::CanonicalJson::as_str)
            .ok_or_else(|| inv_shape(format!("{label} missing {k}")))
    };
    Ok((
        field("signerUserId")?.to_owned(),
        field("signerDeviceId")?.to_owned(),
        field(fp_key)?.to_owned(),
    ))
}

fn extract_signer_triplet(
    obj: &crate::canonical::CanonicalObject<'_>,
    label: &str,
) -> KeyingResult<(String, String, String)> {
    extract_signer_triplet_field(obj, "signerKeyFingerprint", label)
}

fn verify_one_manifest_bundle(
    raw: &str,
    expected_kind: TransparencyManifestObjectKind,
    expected_org_id: &str,
    expected_doc_id: Option<&str>,
    index: &VerifiedSignerIndex,
) -> KeyingResult<(String, TransparencyLeaf, Vec<PrincipalHeadTuple>)> {
    let parsed = parse_canonical_json_within(raw, MAX_KEYING_ARTIFACT_VALUES)?;
    let ev_obj = parsed
        .as_object()
        .and_then(|o| o.get("event"))
        .and_then(crate::canonical::CanonicalJson::as_object)
        .ok_or_else(|| inv_shape("access manifest bundle missing event"))?;
    let (signer_uid, signer_dev, signer_fp) = extract_signer_triplet(ev_obj, "access event")?;
    let signer = index.resolve_authorized_signer(&signer_uid, &signer_dev, &signer_fp)?;

    let art = artifact(raw);
    let mut obligations = Obligations::new();
    let (object_id, epoch, prev_hash, manifest_hash, cited_heads) =
        read_artifact(Some(&art), "accessManifestBundle", |val| {
            let rec = val
                .as_record()
                .ok_or_else(|| inv_shape("access manifest bundle must be an object"))?;
            let verified_ev = verify_signed_access_event(
                AccessEventBody::Value(rec.get("body")),
                rec.get("event"),
                &signer.signing_public_key,
                &mut obligations,
            )?;
            let manifest = AccessManifest::normalize(rec.get("manifest"))?;
            let hashed = hash_access_manifest(manifest, None)?;
            let mh = encode_lower_hex(&hashed.manifest_hash);
            if hashed.manifest.event_hash != encode_lower_hex(&verified_ev.event_hash) {
                return refuse(
                    KeyingVerificationCode::HashMismatch,
                    "access manifest eventHash does not match signed event",
                );
            }
            if hashed.manifest.object_kind.as_str() != expected_kind.as_str()
                || hashed.manifest.organization_id.as_str() != expected_org_id
                || expected_doc_id.is_some_and(|d| hashed.manifest.object_id.as_str() != d)
            {
                return refuse(
                    KeyingVerificationCode::ObjectMismatch,
                    "access manifest scope mismatch",
                );
            }
            let ep = f64_to_pos_u64(hashed.manifest.epoch, "manifest.epoch")?;
            let mut cited = Vec::with_capacity(hashed.manifest.referenced_principal_heads.len());
            for h in &hashed.manifest.referenced_principal_heads {
                cited.push((
                    expected_org_id.to_owned(),
                    h.principal_type.as_str(),
                    h.principal_id.as_str().to_owned(),
                    f64_to_pos_u64(h.version, "referencedPrincipalHead.version")?,
                    f64_to_pos_u64(h.key_epoch, "referencedPrincipalHead.keyEpoch")?,
                    h.state_hash.to_owned(),
                    h.key_fingerprint.to_owned(),
                ));
            }
            Ok((
                hashed.manifest.object_id.as_str().to_owned(),
                ep,
                hashed
                    .manifest
                    .previous_manifest_hash
                    .map(ToOwned::to_owned),
                mh,
                cited,
            ))
        })
        .map_err(|err| read_core_err(&err))??;
    verify_obligations(&obligations)?;
    let leaf = TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: expected_kind,
        object_id,
        organization_id: expected_org_id.to_owned(),
        epoch,
        prev_hash,
        manifest_hash: manifest_hash.clone(),
    });
    Ok((manifest_hash, leaf, cited_heads))
}

fn verify_manifest_bundles(
    bundles: &[String],
    expected_kind: TransparencyManifestObjectKind,
    expected_org_id: &str,
    expected_doc_id: Option<&str>,
    index: &VerifiedSignerIndex,
    verified_policy_heads: &BTreeSet<PrincipalHeadTuple>,
    leaves: &mut Vec<TransparencyLeaf>,
) -> KeyingResult<BTreeSet<String>> {
    let mut verified_hashes = BTreeSet::new();
    for raw in bundles {
        let (hash, leaf, cited_heads) = verify_one_manifest_bundle(
            raw,
            expected_kind,
            expected_org_id,
            expected_doc_id,
            index,
        )?;
        for cited in &cited_heads {
            if !verified_policy_heads.contains(cited) {
                return refuse(
                    KeyingVerificationCode::MissingDependency,
                    "access manifest cites a referencedPrincipalHead absent from verified principalPolicies",
                );
            }
        }
        verified_hashes.insert(hash);
        leaves.push(leaf);
    }
    Ok(verified_hashes)
}

fn decode_verified_epoch_dek(
    content_keys: &BTreeMap<u64, String>,
    expected_doc_id: &str,
    epoch: u64,
    expected_commitment: &str,
) -> KeyingResult<Option<Zeroizing<[u8; 32]>>> {
    let Some(dek_b64) = content_keys.get(&epoch) else {
        return Ok(None);
    };
    let dek_vec = decode_canonical_base64_of_length(dek_b64, 32).ok_or_else(|| {
        inv_shape("provenance bundle contentKey must be 32-byte canonical base64")
    })?;
    let dek_arr: [u8; 32] = dek_vec
        .try_into()
        .map_err(|_| inv_shape("provenance bundle contentKey must be 32 bytes"))?;
    let dek = Zeroizing::new(dek_arr);
    if derive_document_content_key_commitment(expected_doc_id, epoch, &dek)? != expected_commitment
    {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "provenance bundle contentKey does not match signed contentKeyCommitment",
        );
    }
    Ok(Some(dek))
}

fn verify_one_content_key_bundle(
    raw: &str,
    content_keys: &BTreeMap<u64, String>,
    expected_org_id: &str,
    expected_doc_id: &str,
    index: &VerifiedSignerIndex,
) -> KeyingResult<VerifiedContentKeyEpoch> {
    let parsed = parse_canonical_json_within(raw, MAX_KEYING_ARTIFACT_VALUES)?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| inv_shape("contentKeyBundle must be an object"))?;
    let (signer_uid, signer_dev, signer_fp) = extract_signer_triplet(obj, "contentKeyBundle")?;
    let signer = index.resolve_authorized_signer(&signer_uid, &signer_dev, &signer_fp)?;

    let art = artifact(raw);
    let mut obligations = Obligations::new();
    let entry = read_artifact(Some(&art), "contentKeyBundle", |val| {
        let b = DocumentContentKeyBundle::normalize_signed(val)?;
        if b.organization_id.as_str() != expected_org_id
            || b.document_id.as_str() != expected_doc_id
        {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "contentKeyBundle scope does not match provenance bundle document",
            );
        }
        if encode_lower_hex(&sha256_bytes(&signer.signing_public_key)) != b.signer_key_fingerprint {
            return refuse(
                KeyingVerificationCode::SignerMismatch,
                "contentKeyBundle signerKeyFingerprint mismatch",
            );
        }
        let sig = b
            .signature
            .and_then(JsString::well_formed)
            .and_then(decode_canonical_signature)
            .ok_or_else(|| {
                KeyingRefusal::verification(
                    KeyingVerificationCode::SignatureMismatch,
                    "contentKeyBundle signature invalid",
                )
            })?;
        obligations.require(
            sig,
            b.signing_bytes()?,
            &signer.signing_public_key,
            KeyingRefusal::verification(
                KeyingVerificationCode::SignatureMismatch,
                "contentKeyBundle signature verification failed",
            ),
        );
        let ep = u64::from(b.content_key_epoch);
        let dek =
            decode_verified_epoch_dek(content_keys, expected_doc_id, ep, b.content_key_commitment)?;
        Ok(VerifiedContentKeyEpoch {
            content_key_epoch: ep,
            content_key_commitment: b.content_key_commitment.to_owned(),
            link_set_manifest_hash: b.link_set_manifest_hash.to_owned(),
            bundle_hash: encode_lower_hex(&b.hash()?),
            dek,
        })
    })
    .map_err(|err| read_core_err(&err))??;
    verify_obligations(&obligations)?;
    Ok(entry)
}

fn verify_content_key_bundles(
    bundles: &[String],
    content_keys: &BTreeMap<u64, String>,
    expected_org_id: &str,
    expected_doc_id: &str,
    index: &VerifiedSignerIndex,
    leaves: &mut Vec<TransparencyLeaf>,
) -> KeyingResult<BTreeMap<u64, VerifiedContentKeyEpoch>> {
    let mut epochs = BTreeMap::new();
    for raw in bundles {
        let entry = verify_one_content_key_bundle(
            raw,
            content_keys,
            expected_org_id,
            expected_doc_id,
            index,
        )?;
        if epochs.insert(entry.content_key_epoch, entry).is_some() {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "duplicate contentKeyBundle epoch in provenance bundle",
            );
        }
    }
    let mut prev_bundle_hash: Option<String> = None;
    let mut expected_epoch: u64 = 1;
    for entry in epochs.values() {
        if entry.content_key_epoch != expected_epoch {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "contentKeyBundles must form a contiguous 1..=N epoch chain with no gaps",
            );
        }
        leaves.push(TransparencyLeaf::DocumentContentKeyBundle(
            DocumentContentKeyBundleLeaf {
                document_id: expected_doc_id.to_owned(),
                organization_id: expected_org_id.to_owned(),
                content_key_epoch: entry.content_key_epoch,
                prev_hash: prev_bundle_hash.clone(),
                bundle_hash: entry.bundle_hash.clone(),
                link_set_manifest_hash: entry.link_set_manifest_hash.clone(),
                content_key_commitment: entry.content_key_commitment.clone(),
            },
        ));
        prev_bundle_hash = Some(entry.bundle_hash.clone());
        expected_epoch = expected_epoch.saturating_add(1);
    }
    Ok(epochs)
}

pub(super) struct VerifiedBundleArtifacts {
    pub(super) signers: VerifiedSignerIndex,
    pub(super) document_manifest_hashes: BTreeSet<String>,
    pub(super) content_key_epochs: BTreeMap<u64, VerifiedContentKeyEpoch>,
    pub(super) leaves: Vec<TransparencyLeaf>,
}

pub(super) fn verify_bundle_artifacts(
    bundle: &ProvenanceBundle,
) -> KeyingResult<VerifiedBundleArtifacts> {
    if bundle.user_identities.is_empty() {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "provenance bundle must contain at least one verified user identity",
        );
    }
    let mut signers = VerifiedSignerIndex::new();
    let mut leaves = Vec::new();
    for id in &bundle.user_identities {
        verify_one_identity(id, &bundle.api_origin, &mut signers, &mut leaves)?;
    }
    let verified_policy_heads = verify_policies(&bundle.principal_policies, &signers, &mut leaves)?;
    let _ = verify_manifest_bundles(
        &bundle.container_manifests,
        TransparencyManifestObjectKind::Container,
        &bundle.organization_id,
        None,
        &signers,
        &verified_policy_heads,
        &mut leaves,
    )?;
    let document_manifest_hashes = verify_manifest_bundles(
        &bundle.document_manifests,
        TransparencyManifestObjectKind::Document,
        &bundle.organization_id,
        Some(&bundle.document_id),
        &signers,
        &verified_policy_heads,
        &mut leaves,
    )?;
    let content_key_epochs = verify_content_key_bundles(
        &bundle.content_key_bundles,
        &bundle.content_keys,
        &bundle.organization_id,
        &bundle.document_id,
        &signers,
        &mut leaves,
    )?;
    Ok(VerifiedBundleArtifacts {
        signers,
        document_manifest_hashes,
        content_key_epochs,
        leaves,
    })
}
