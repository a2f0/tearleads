//! Helper builders for `.tlproof` v1 export: extracting verified projection
//! artifacts, URL-encoding `logId`s, and assembling the final bundle for strict
//! self-verification.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::provenance::{
    ProvenanceBundle, ProvenancePrincipalPolicy, ProvenanceUpdateEntry, ProvenanceUserIdentity,
};
use tearleads_core::transparency::{
    LogProofBundle, SignedTransparencyCheckpoint, TransparencyInclusionProofEntry,
    TransparencyProofEnvelope, TransparencyTrustManifest,
};
use zeroize::Zeroizing;

use crate::sync::{SyncError, artifact_from_json};

pub(super) struct CollectedProjectionArtifacts {
    pub(super) organization_id: String,
    pub(super) container_manifests: Vec<String>,
    pub(super) document_manifests: Vec<String>,
    pub(super) content_key_bundles_by_epoch: BTreeMap<u64, String>,
    pub(super) principal_policies: Vec<ProvenancePrincipalPolicy>,
    pub(super) cited_user_ids: BTreeSet<String>,
}

pub(super) fn encode_log_id_segment(log_id: &str) -> String {
    let mut out = String::with_capacity(log_id.len().saturating_add(16));
    for byte in log_id.as_bytes() {
        let safe = byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_' | b'.' | b'~');
        if safe {
            out.push(char::from(*byte));
        } else {
            let hi = byte >> 4;
            let lo = byte & 0x0f;
            out.push('%');
            out.push(hex_upper(hi));
            out.push(hex_upper(lo));
        }
    }
    out
}

const fn hex_upper(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        10..=15 => (b'A' + (nibble - 10)) as char,
        _ => '0',
    }
}

pub(super) fn canonical_json_of_value(val: &Value) -> Result<String, SyncError> {
    Ok(artifact_from_json(val)?.json)
}

fn push_unique_manifest(
    val: &Value,
    seen_hashes: &mut BTreeSet<String>,
    out: &mut Vec<String>,
    cited_user_ids: &mut BTreeSet<String>,
) -> Result<(), SyncError> {
    let Some(obj) = val.as_object() else {
        return Ok(());
    };
    let hash = obj
        .get("manifestHash")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if hash.is_empty() || !seen_hashes.insert(hash.to_owned()) {
        return Ok(());
    }
    if let Some(uid) = obj
        .get("event")
        .and_then(|e| e.get("signerUserId"))
        .and_then(Value::as_str)
        && !uid.is_empty()
    {
        cited_user_ids.insert(uid.to_owned());
    }
    let bundle_obj = crate::json_obj! {
        "body": obj.get("body").cloned().unwrap_or(Value::Null),
        "event": obj.get("event").cloned().unwrap_or(Value::Null),
        "manifest": obj.get("manifest").cloned().unwrap_or(Value::Null),
    };
    out.push(canonical_json_of_value(&bundle_obj)?);
    Ok(())
}

fn collect_policy_evidence(
    doc_projection: &Value,
    cited_user_ids: &mut BTreeSet<String>,
) -> Result<Vec<ProvenancePrincipalPolicy>, SyncError> {
    let mut principal_policies = Vec::new();
    let Some(by_org) = doc_projection
        .get("policyEvidenceByOrganization")
        .and_then(Value::as_object)
    else {
        return Ok(principal_policies);
    };
    for (org_id, ev) in by_org {
        if let Some(org_chain) = ev
            .get("organization")
            .and_then(|o| o.get("chain"))
            .and_then(Value::as_array)
        {
            let mut chain = Vec::new();
            for st in org_chain {
                if let Some(uid) = st.get("signerUserId").and_then(Value::as_str) {
                    cited_user_ids.insert(uid.to_owned());
                }
                chain.push(canonical_json_of_value(st)?);
            }
            if !chain.is_empty() {
                principal_policies.push(ProvenancePrincipalPolicy {
                    organization_id: org_id.clone(),
                    principal_type: ManagedPrincipalKind::Organization,
                    principal_id: org_id.clone(),
                    state_chain: chain,
                });
            }
        }
        if let Some(groups) = ev.get("groups").and_then(Value::as_array) {
            for g in groups {
                let Some(gid) = g
                    .get("head")
                    .and_then(|h| h.get("principalId"))
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                let mut chain = Vec::new();
                if let Some(arr) = g.get("chain").and_then(Value::as_array) {
                    for st in arr {
                        if let Some(uid) = st.get("signerUserId").and_then(Value::as_str) {
                            cited_user_ids.insert(uid.to_owned());
                        }
                        chain.push(canonical_json_of_value(st)?);
                    }
                }
                if !chain.is_empty() {
                    principal_policies.push(ProvenancePrincipalPolicy {
                        organization_id: org_id.clone(),
                        principal_type: ManagedPrincipalKind::Group,
                        principal_id: gid.to_owned(),
                        state_chain: chain,
                    });
                }
            }
        }
    }
    Ok(principal_policies)
}

pub(super) fn extract_projection_artifacts(
    doc_projection: &Value,
    organization_id: &str,
) -> Result<CollectedProjectionArtifacts, SyncError> {
    let mut cited_user_ids = BTreeSet::new();
    let mut doc_manifests = Vec::new();
    let mut seen_doc = BTreeSet::new();
    if let Some(arr) = doc_projection
        .get("documentManifestHistory")
        .and_then(Value::as_array)
    {
        for item in arr {
            push_unique_manifest(item, &mut seen_doc, &mut doc_manifests, &mut cited_user_ids)?;
        }
    }
    if let Some(head) = doc_projection.get("documentManifest") {
        push_unique_manifest(head, &mut seen_doc, &mut doc_manifests, &mut cited_user_ids)?;
    }

    let mut container_manifests = Vec::new();
    let mut seen_container = BTreeSet::new();
    if let Some(arr) = doc_projection
        .get("documentContainerManifestHistory")
        .and_then(Value::as_array)
    {
        for item in arr {
            push_unique_manifest(
                item,
                &mut seen_container,
                &mut container_manifests,
                &mut cited_user_ids,
            )?;
        }
    }
    if let Some(paths) = doc_projection
        .get("authorizingPaths")
        .and_then(Value::as_array)
    {
        for path in paths {
            if let Some(arr) = path.as_array() {
                for item in arr {
                    push_unique_manifest(
                        item,
                        &mut seen_container,
                        &mut container_manifests,
                        &mut cited_user_ids,
                    )?;
                }
            }
        }
    }

    let mut content_key_bundles_by_epoch = BTreeMap::new();
    if let Some(bundle) = doc_projection.get("contentKeyBundle") {
        record_signed_content_key_bundle(
            bundle,
            &mut content_key_bundles_by_epoch,
            &mut cited_user_ids,
        )?;
    }
    let principal_policies = collect_policy_evidence(doc_projection, &mut cited_user_ids)?;

    Ok(CollectedProjectionArtifacts {
        organization_id: organization_id.to_owned(),
        container_manifests,
        document_manifests: doc_manifests,
        content_key_bundles_by_epoch,
        principal_policies,
        cited_user_ids,
    })
}

pub(super) fn record_signed_content_key_bundle(
    wrapper: &Value,
    out: &mut BTreeMap<u64, String>,
    cited_user_ids: &mut BTreeSet<String>,
) -> Result<(), SyncError> {
    let signed = wrapper.get("signedBundle").unwrap_or(wrapper);
    let Some(epoch) = signed.get("contentKeyEpoch").and_then(Value::as_u64) else {
        return Ok(());
    };
    if let Some(uid) = signed.get("signerUserId").and_then(Value::as_str)
        && !uid.is_empty()
    {
        cited_user_ids.insert(uid.to_owned());
    }
    let canonical = canonical_json_of_value(signed)?;
    let _ = out.entry(epoch).or_insert(canonical);
    Ok(())
}

pub(super) struct BuildExportBundleInput<'a> {
    pub(super) api_origin: &'a str,
    pub(super) document_id: &'a str,
    pub(super) exported_at: &'a str,
    pub(super) trust_manifest: TransparencyTrustManifest,
    pub(super) proj: CollectedProjectionArtifacts,
    pub(super) identities: Vec<ProvenanceUserIdentity>,
    pub(super) deks: &'a BTreeMap<u32, Zeroizing<[u8; 32]>>,
    pub(super) updates: Vec<ProvenanceUpdateEntry>,
    pub(super) witnessed_by_log: &'a BTreeMap<String, SignedTransparencyCheckpoint>,
    pub(super) inclusions_by_log: &'a BTreeMap<String, Vec<TransparencyInclusionProofEntry>>,
}

pub(super) fn build_provenance_bundle_for_export(
    input: BuildExportBundleInput<'_>,
) -> ProvenanceBundle {
    let BuildExportBundleInput {
        api_origin,
        document_id,
        exported_at,
        trust_manifest,
        proj,
        identities,
        deks,
        updates,
        witnessed_by_log,
        inclusions_by_log,
    } = input;
    let mut content_keys = BTreeMap::new();
    for (&epoch, dek) in deks {
        let _ = content_keys.insert(u64::from(epoch), encode_canonical_base64(&**dek));
    }
    let mut logs = Vec::new();
    for (log_id, witnessed) in witnessed_by_log {
        let inclusions = inclusions_by_log.get(log_id).cloned().unwrap_or_default();
        if inclusions.is_empty() {
            continue;
        }
        logs.push(LogProofBundle {
            log_id: log_id.clone(),
            current_checkpoint: witnessed.clone(),
            witnessed_checkpoint: witnessed.clone(),
            witness_consistency_proof: Vec::new(),
            client_consistency_proof: Vec::new(),
            client_witness_consistency_proof: Vec::new(),
            inclusions,
        });
    }
    ProvenanceBundle {
        api_origin: api_origin.to_owned(),
        document_id: document_id.to_owned(),
        organization_id: proj.organization_id,
        exported_at: exported_at.to_owned(),
        trust_manifest: Some(trust_manifest),
        user_identities: identities,
        principal_policies: proj.principal_policies,
        container_manifests: proj.container_manifests,
        document_manifests: proj.document_manifests,
        content_key_bundles: proj.content_key_bundles_by_epoch.into_values().collect(),
        content_keys,
        updates,
        historical_checkpoints: Vec::new(),
        transparency_proof: TransparencyProofEnvelope { logs },
    }
}
