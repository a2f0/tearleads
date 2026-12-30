//! Cryptographic verification of `PrincipalPolicyState` chains,
//! `AccessManifest` bundles (including predecessor, dependency, and cited
//! principal-head closure), and `SignedDocumentContentKeyBundle` artifacts
//! inside `.tlproof` v1 bundles.

use std::collections::{BTreeMap, BTreeSet};

use super::bundle::{ProvenanceBundle, ProvenancePrincipalPolicy};
use super::verify_ckb::{
    ContentKeyVerifyContext, VerifiedContentKeyEpoch, verify_content_key_bundles,
};
use super::verify_identities::{
    VerifiedSignerIndex, artifact, f64_to_pos_u64, read_core_err, verify_obligations,
    verify_one_identity,
};
use crate::canonical::parse_canonical_json_within;
use crate::encode_lower_hex;
use crate::keying::container::access::{
    AccessEventBody, AccessEventEvidence, AccessManifest, AccessManifestExpectations, Cited,
    ExpectedAccessObject, hash_access_manifest, verify_access_manifest, verify_signed_access_event,
};
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::principal::{PreviousStateHash, verify_signed_principal_state};
use crate::keying::{
    KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations, read_artifact, refuse,
};
use crate::transparency::{
    AccessManifestHeadLeaf, PrincipalPolicyHeadLeaf, TransparencyLeaf,
    TransparencyManifestObjectKind,
};

type PrincipalHeadTuple = (String, &'static str, String, u64, u64, String, String);

pub(super) fn inv_shape(msg: impl Into<String>) -> KeyingRefusal {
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

pub(super) fn extract_signer_triplet(
    obj: &crate::canonical::CanonicalObject<'_>,
    label: &str,
) -> KeyingResult<(String, String, String)> {
    extract_signer_triplet_field(obj, "signerKeyFingerprint", label)
}

struct VerifiedManifestEntry {
    object_id: String,
    epoch: u64,
    manifest_hash: String,
    previous_manifest_hash: Option<String>,
    dependency_manifest_hashes: Vec<String>,
    cited_policy_heads: Vec<PrincipalHeadTuple>,
    leaf: TransparencyLeaf,
}

fn collect_cited_policy_heads(
    manifest: &AccessManifest<'_>,
    expected_org_id: &str,
) -> KeyingResult<Vec<PrincipalHeadTuple>> {
    let mut cited = Vec::with_capacity(manifest.referenced_principal_heads.len());
    for h in &manifest.referenced_principal_heads {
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
    Ok(cited)
}

fn verify_one_manifest_bundle(
    raw: &str,
    expected_kind: TransparencyManifestObjectKind,
    expected_org_id: &str,
    expected_doc_id: Option<&str>,
    index: &VerifiedSignerIndex,
) -> KeyingResult<VerifiedManifestEntry> {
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
    let (object_id, epoch, prev_hash, manifest_hash, dep_hashes, cited_heads) =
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
            let ev_hash = encode_lower_hex(&verified_ev.event_hash);
            let u = &verified_ev.event.unsigned;
            verify_access_manifest(
                &hashed,
                &AccessManifestExpectations {
                    expected_manifest_hash: Cited::Text(&mh),
                    event: AccessEventEvidence {
                        event_hash: Cited::Text(&ev_hash),
                        object_kind: Cited::Text(u.object_kind.as_str()),
                        object_id: Cited::Text(u.object_id.as_str()),
                        organization_id: Cited::Text(u.organization_id.as_str()),
                        previous_manifest_hash: Cited::nullable(u.previous_manifest_hash),
                    },
                    expected_object: expected_doc_id.map(|doc_id| ExpectedAccessObject {
                        object_kind: Cited::Text(expected_kind.as_str()),
                        object_id: Cited::Text(doc_id),
                    }),
                    expected_previous_manifest_hash: None,
                },
                None,
            )?;
            if hashed.manifest.object_kind.as_str() != expected_kind.as_str()
                || hashed.manifest.organization_id.as_str() != expected_org_id
            {
                return refuse(
                    KeyingVerificationCode::ObjectMismatch,
                    "access manifest scope mismatch",
                );
            }
            let ep = f64_to_pos_u64(hashed.manifest.epoch, "manifest.epoch")?;
            let deps: Vec<String> = u
                .dependency_manifest_hashes
                .iter()
                .map(|h| h.as_str().to_owned())
                .collect();
            let cited = collect_cited_policy_heads(&hashed.manifest, expected_org_id)?;
            Ok((
                hashed.manifest.object_id.as_str().to_owned(),
                ep,
                hashed
                    .manifest
                    .previous_manifest_hash
                    .map(ToOwned::to_owned),
                mh,
                deps,
                cited,
            ))
        })
        .map_err(|err| read_core_err(&err))??;
    verify_obligations(&obligations)?;
    let leaf = TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: expected_kind,
        object_id: object_id.clone(),
        organization_id: expected_org_id.to_owned(),
        epoch,
        prev_hash: prev_hash.clone(),
        manifest_hash: manifest_hash.clone(),
    });
    Ok(VerifiedManifestEntry {
        object_id,
        epoch,
        manifest_hash,
        previous_manifest_hash: prev_hash,
        dependency_manifest_hashes: dep_hashes,
        cited_policy_heads: cited_heads,
        leaf,
    })
}

fn verify_manifest_bundles(
    bundles: &[String],
    expected_kind: TransparencyManifestObjectKind,
    expected_org_id: &str,
    expected_doc_id: Option<&str>,
    index: &VerifiedSignerIndex,
    verified_policy_heads: &BTreeSet<PrincipalHeadTuple>,
    leaves: &mut Vec<TransparencyLeaf>,
) -> KeyingResult<(BTreeSet<String>, Vec<String>)> {
    let mut verified_by_hash: BTreeMap<String, (String, u64)> = BTreeMap::new();
    let mut entries = Vec::with_capacity(bundles.len());
    let mut dependency_refs = Vec::new();
    for raw in bundles {
        let entry = verify_one_manifest_bundle(
            raw,
            expected_kind,
            expected_org_id,
            expected_doc_id,
            index,
        )?;
        for cited in &entry.cited_policy_heads {
            if !verified_policy_heads.contains(cited) {
                return refuse(
                    KeyingVerificationCode::MissingDependency,
                    "access manifest cites a referencedPrincipalHead absent from verified principalPolicies",
                );
            }
        }
        dependency_refs.extend(entry.dependency_manifest_hashes.iter().cloned());
        verified_by_hash.insert(
            entry.manifest_hash.clone(),
            (entry.object_id.clone(), entry.epoch),
        );
        leaves.push(entry.leaf.clone());
        entries.push(entry);
    }
    for entry in &entries {
        match (&entry.previous_manifest_hash, entry.epoch) {
            (None, 1) => {}
            (Some(_), 1) => {
                return refuse(
                    KeyingVerificationCode::StalePredecessor,
                    "genesis access manifest epoch 1 must not cite previousManifestHash",
                );
            }
            (None, _) => {
                return refuse(
                    KeyingVerificationCode::MissingDependency,
                    "non-genesis access manifest must cite previousManifestHash",
                );
            }
            (Some(prev), ep) => {
                let Some((prev_obj_id, prev_epoch)) = verified_by_hash.get(prev) else {
                    return refuse(
                        KeyingVerificationCode::MissingDependency,
                        "access manifest cites a previousManifestHash absent from verified manifests",
                    );
                };
                if prev_obj_id != &entry.object_id {
                    return refuse(
                        KeyingVerificationCode::ObjectMismatch,
                        "access manifest previousManifestHash belongs to a different objectId",
                    );
                }
                if ep != prev_epoch.saturating_add(1) {
                    return refuse(
                        KeyingVerificationCode::StalePredecessor,
                        "access manifest epoch must increment by 1 from previousManifestHash",
                    );
                }
            }
        }
    }
    Ok((verified_by_hash.into_keys().collect(), dependency_refs))
}

pub(super) struct VerifiedBundleArtifacts {
    pub(super) signers: VerifiedSignerIndex,
    pub(super) document_manifest_hashes: BTreeSet<String>,
    pub(super) all_manifest_hashes: BTreeSet<String>,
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
    if bundle.document_manifests.is_empty() {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "provenance bundle must contain at least one verified document access manifest",
        );
    }
    let mut signers = VerifiedSignerIndex::new();
    let mut leaves = Vec::new();
    for id in &bundle.user_identities {
        verify_one_identity(id, &bundle.api_origin, &mut signers, &mut leaves)?;
    }
    let verified_policy_heads = verify_policies(&bundle.principal_policies, &signers, &mut leaves)?;
    let (container_manifest_hashes, container_deps) = verify_manifest_bundles(
        &bundle.container_manifests,
        TransparencyManifestObjectKind::Container,
        &bundle.organization_id,
        None,
        &signers,
        &verified_policy_heads,
        &mut leaves,
    )?;
    let (document_manifest_hashes, document_deps) = verify_manifest_bundles(
        &bundle.document_manifests,
        TransparencyManifestObjectKind::Document,
        &bundle.organization_id,
        Some(&bundle.document_id),
        &signers,
        &verified_policy_heads,
        &mut leaves,
    )?;
    let mut all_manifest_hashes = container_manifest_hashes.clone();
    all_manifest_hashes.extend(document_manifest_hashes.iter().cloned());
    for dep in container_deps.iter().chain(document_deps.iter()) {
        if !all_manifest_hashes.contains(dep) {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "access event cites a dependencyManifestHash absent from verified manifests",
            );
        }
    }
    let ckb_ctx = ContentKeyVerifyContext {
        content_keys: &bundle.content_keys,
        expected_org_id: &bundle.organization_id,
        expected_doc_id: &bundle.document_id,
        index: &signers,
        container_manifest_hashes: &container_manifest_hashes,
        document_manifest_hashes: &document_manifest_hashes,
    };
    let content_key_epochs =
        verify_content_key_bundles(&bundle.content_key_bundles, &ckb_ctx, &mut leaves)?;
    Ok(VerifiedBundleArtifacts {
        signers,
        document_manifest_hashes,
        all_manifest_hashes,
        content_key_epochs,
        leaves,
    })
}
