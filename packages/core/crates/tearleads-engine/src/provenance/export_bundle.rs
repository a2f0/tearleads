//! Helper builders for `.tlproof` v1 export: extracting verified projection
//! artifacts, URL-encoding `logId`s, and assembling the final bundle for strict
//! self-verification.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use loro::LoroDoc;
use serde_json::Value;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::document::peer_claim::parse_signed_document_peer_claim;
use tearleads_core::provenance::{
    MAX_PROVENANCE_UPDATES, ProvenanceBundle, ProvenancePrincipalPolicy, ProvenanceUpdateEntry,
    ProvenanceUserIdentity,
};
use tearleads_core::transparency::{
    LogProofBundle, SignedTransparencyCheckpoint, TransparencyInclusionProofEntry,
    TransparencyProofEnvelope, TransparencyTrustManifest,
};
use zeroize::Zeroizing;

use super::export_policy::PendingPolicySource;
use super::export_read::{
    canonical_json_of_value, cite_user, filled_text, list, number, own_peer_claims, required,
};
use crate::crdt::import_update_slice;
use crate::sync::SyncError;

pub(super) struct ExportWork {
    pub(super) doc_projection: Value,
    pub(super) proj: CollectedProjectionArtifacts,
    pub(super) expected_ls: String,
    pub(super) expected_th: String,
    pub(super) current_epoch: u32,
    pub(super) current_commitment: String,
    pub(super) deks: BTreeMap<u32, Zeroizing<[u8; 32]>>,
    pub(super) raw_updates: Vec<Value>,
    pub(super) seen_cursors: BTreeSet<String>,
    pub(super) pending_policy_sources: VecDeque<PendingPolicySource>,
    pub(super) active_policy: Option<PendingPolicySource>,
    pub(super) pending_users: VecDeque<String>,
    pub(super) active_user: Option<PendingUserIdentity>,
    pub(super) identities: Vec<ProvenanceUserIdentity>,
    pub(super) updates: Vec<ProvenanceUpdateEntry>,
    pub(super) pending_checkpoint_logs: VecDeque<String>,
    pub(super) active_checkpoint_log: Option<String>,
    pub(super) witnessed_by_log: BTreeMap<String, SignedTransparencyCheckpoint>,
    pub(super) pending_inclusions: VecDeque<(String, String)>,
    pub(super) active_inclusion: Option<(String, String)>,
    pub(super) inclusions_by_log: BTreeMap<String, Vec<TransparencyInclusionProofEntry>>,
}

/// An identity whose device states are still being read.
pub(super) struct PendingUserIdentity {
    pub(super) identity: ProvenanceUserIdentity,
    pub(super) next_after_version: Option<u64>,
    pub(super) pages_fetched: u32,
}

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

/// Signed manifests of one kind of object, each of them once.
#[derive(Default)]
struct ManifestList {
    seen_hashes: BTreeSet<String>,
    bundles: Vec<String>,
}

impl ManifestList {
    fn add(
        &mut self,
        manifest: &Value,
        cited_user_ids: &mut BTreeSet<String>,
    ) -> Result<(), SyncError> {
        let Some(hash) = filled_text(manifest, "manifestHash") else {
            return Ok(());
        };
        if !self.seen_hashes.insert(hash.to_owned()) {
            return Ok(());
        }
        // The event comes with its body, either in an object of its own or next to the manifest.
        let signed = manifest
            .get("event")
            .filter(|event| event.get("event").is_some())
            .unwrap_or(manifest);
        let part = |of: &Value, field| of.get(field).cloned().unwrap_or(Value::Null);
        let event = part(signed, "event");
        cite_user(cited_user_ids, &event, "signerUserId");
        self.bundles
            .push(canonical_json_of_value(&crate::json_obj! {
                "body": part(signed, "body"),
                "event": event,
                "manifest": part(manifest, "manifest"),
            })?);
        Ok(())
    }

    fn add_all(
        &mut self,
        manifests: &[Value],
        cited_user_ids: &mut BTreeSet<String>,
    ) -> Result<(), SyncError> {
        manifests
            .iter()
            .try_for_each(|manifest| self.add(manifest, cited_user_ids))
    }
}

pub(super) fn extract_projection_artifacts(
    doc_projection: &Value,
    organization_id: &str,
) -> Result<CollectedProjectionArtifacts, SyncError> {
    let cited = &mut BTreeSet::new();
    let all = |object, field| list(object, field).unwrap_or_default();
    let mut documents = ManifestList::default();
    for field in ["documentManifestHistory", "documentManifestPredecessors"] {
        documents.add_all(all(doc_projection, field), cited)?;
    }
    if let Some(head) = doc_projection.get("documentManifest") {
        documents.add(head, cited)?;
    }

    let mut containers = ManifestList::default();
    containers.add_all(
        all(doc_projection, "documentContainerManifestHistory"),
        cited,
    )?;
    for entry in all(doc_projection, "authorizingContainerPaths") {
        containers.add_all(all(entry, "path"), cited)?;
        for kek in all(entry, "containerKeks") {
            containers.add_all(all(kek, "containerManifestHistory"), cited)?;
        }
    }
    for path in all(doc_projection, "documentManifestContainerPaths") {
        containers.add_all(path.as_array().map_or(&[], Vec::as_slice), cited)?;
    }

    let mut content_key_bundles_by_epoch = BTreeMap::new();
    if let Some(bundle) = doc_projection.get("contentKeyBundle") {
        record_signed_content_key_bundle(bundle, &mut content_key_bundles_by_epoch, cited)?;
    }

    Ok(CollectedProjectionArtifacts {
        organization_id: organization_id.to_owned(),
        container_manifests: containers.bundles,
        document_manifests: documents.bundles,
        content_key_bundles_by_epoch,
        principal_policies: Vec::new(),
        cited_user_ids: std::mem::take(cited),
    })
}

pub(super) fn record_signed_content_key_bundle(
    wrapper: &Value,
    out: &mut BTreeMap<u64, String>,
    cited_user_ids: &mut BTreeSet<String>,
) -> Result<(), SyncError> {
    let signed = wrapper.get("signedBundle").unwrap_or(wrapper);
    let Some(epoch) = number(signed, "contentKeyEpoch") else {
        return Ok(());
    };
    cite_user(cited_user_ids, signed, "signerUserId");
    let canonical = canonical_json_of_value(signed)?;
    let _ = out.entry(epoch).or_insert(canonical);
    Ok(())
}

/// Keeps the updates of one page until all are there, and notes who wrote them.
pub(super) fn add_pulled_updates(
    work: &mut ExportWork,
    updates: &[Value],
) -> Result<(), SyncError> {
    if work.raw_updates.len().saturating_add(updates.len()) > MAX_PROVENANCE_UPDATES {
        return Err(SyncError::protocol(
            "document exceeds maximum update count for .tlproof export",
        ));
    }
    for header in updates
        .iter()
        .filter_map(|update| update.get("writeHeader"))
    {
        cite_user(&mut work.proj.cited_user_ids, header, "writerUserId");
    }
    work.raw_updates.extend_from_slice(updates);
    Ok(())
}

pub(super) fn ingest_dek_log_page(
    document_id: &str,
    last_epoch: &mut u32,
    resp: &Value,
    out: &mut BTreeMap<u64, String>,
    cited_user_ids: &mut BTreeSet<String>,
) -> Result<bool, SyncError> {
    if let Some(resp_doc_id) = resp.get("documentId").and_then(Value::as_str)
        && resp_doc_id != document_id
    {
        return Err(SyncError::protocol("document DEK log documentId mismatch"));
    }
    let epochs = required(
        list(resp, "epochs"),
        "document DEK log response missing epochs",
    )?;
    for entry in epochs {
        let raw_ep = number(entry, "contentKeyEpoch")
            .or_else(|| number(entry.get("signedBundle")?, "contentKeyEpoch"));
        let raw_ep = required(raw_ep, "document DEK log entry missing contentKeyEpoch")?;
        let ep = u32::try_from(raw_ep)
            .map_err(|_| SyncError::protocol("document DEK log epoch exceeds u32"))?;
        if ep == 0 || ep <= *last_epoch {
            return Err(SyncError::protocol(
                "document DEK log epochs must be strictly increasing",
            ));
        }
        record_signed_content_key_bundle(entry, out, cited_user_ids)?;
        *last_epoch = ep;
    }
    let has_more = resp
        .get("hasMore")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if has_more && epochs.is_empty() {
        return Err(SyncError::protocol(
            "document DEK log returned hasMore: true with empty page",
        ));
    }
    Ok(has_more)
}

pub(super) fn collect_peer_claim_authors_from_updates(
    updates: &[ProvenanceUpdateEntry],
    cited_user_ids: &mut BTreeSet<String>,
) -> Result<(), SyncError> {
    let invalid = |reason: String| SyncError::refused(KeyingVerificationCode::InvalidShape, reason);
    let doc = LoroDoc::new();
    for upd in updates {
        let bytes = decode_canonical_base64(&upd.plaintext_base64).ok_or_else(|| {
            invalid("decrypted update plaintextBase64 is not canonical base64".to_owned())
        })?;
        import_update_slice(&doc, &bytes).map_err(|err| {
            invalid(format!(
                "Loro replay failed while harvesting PeerClaim authors: {err}"
            ))
        })?;
    }
    for (peer_id, raw) in own_peer_claims(&doc)? {
        let claim = parse_signed_document_peer_claim(&raw).map_err(|_| {
            invalid(format!(
                "malformed PeerClaim metadata entry for peer {peer_id}"
            ))
        })?;
        if !claim.payload.author_user_id.is_empty() {
            cited_user_ids.insert(claim.payload.author_user_id);
        }
    }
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
        let _ = content_keys.insert(
            u64::from(epoch),
            zeroize::Zeroizing::new(encode_canonical_base64(&**dek)),
        );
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
