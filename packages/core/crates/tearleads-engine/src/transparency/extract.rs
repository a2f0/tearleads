//! Route-aware canonical transparency leaf extraction from HTTP request/response
//! JSON payloads (`#3771`). All extractors are non-generic `#[inline(never)]`
//! functions over `&Value` so WASM binaries avoid monomorphization overhead.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::document::document_content_key_bundle_hash;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode, read_artifact};
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, AttachmentBindingEventLeaf, DocumentContentKeyBundleLeaf,
    PrincipalPolicyHeadLeaf, RootIdentityPopLeaf, TransparencyAttachmentEventType,
    TransparencyLeaf, TransparencyManifestObjectKind, TransparencyProofEnvelope,
    UnsignedRootIdentityPop, UserDeviceStateHeadLeaf, compute_attachment_slot_id_hash,
};

use super::extract_containers::{
    extract_container_create_with_metadata, extract_container_delete, extract_container_kek_log,
    extract_container_mutation, extract_container_writer_projections, extract_provisioning,
};
use super::extract_documents::{
    extract_attachment_bind, extract_attachment_detach, extract_attachment_list,
    extract_document_create_link, extract_document_dek_log, extract_document_pulls,
    extract_document_purge, extract_document_sync, extract_document_writer_projections,
};
use super::route::{TransparencyRouteKind, path_segment};
use super::types::TransparencyLogScope;
use crate::sync::{SyncError, artifact_from_json, hex_lower};

/// Extracted transparency proof obligations for one HTTP response.
#[derive(Debug, Default)]
pub struct ExtractedObligation {
    /// Canonical `v1` leaves whose RFC 6962 `leaf_hash` MUST verify via Merkle inclusion.
    pub required_leaves: Vec<TransparencyLeaf>,
    /// Commitment digests (`stateHash` / `accessManifestHash`) from compact
    /// summary endpoints that MUST match a Merkle-inclusion-verified entry's `lineageHash`.
    pub required_lineage_hashes: Vec<String>,
    /// Additional pinned scopes whose log bundle MUST appear in `transparencyProof`.
    pub required_scopes: Vec<TransparencyLogScope>,
    /// True when the response carries domain artifacts that forbid omitting `transparencyProof`.
    pub requires_envelope: bool,
    /// `(document_id, content_key_epoch, leaf_hash)` records for populating
    /// `document_verified_attribution` coordinates once inclusion succeeds.
    pub attribution_dek_leaves: Vec<(String, u32, String)>,
    seen_leaf_hashes: BTreeSet<String>,
}

impl ExtractedObligation {
    /// Returns true when the response has zero proof obligations (e.g. empty
    /// device chain, empty attachment list, or pure content-only document sync).
    #[must_use]
    pub fn is_empty(&self) -> bool {
        !self.requires_envelope
            && self.required_leaves.is_empty()
            && self.required_lineage_hashes.is_empty()
            && self.required_scopes.is_empty()
    }

    pub(super) fn push_leaf(&mut self, leaf: TransparencyLeaf) -> Result<String, SyncError> {
        let digest = leaf.leaf_hash().map_err(proof_refusal)?;
        let hex = hex_lower(&digest);
        self.requires_envelope = true;
        if self.seen_leaf_hashes.insert(hex.clone()) {
            self.required_leaves.push(leaf);
        }
        Ok(hex)
    }

    pub(super) fn push_lineage_hash(&mut self, hash: String) {
        self.requires_envelope = true;
        if !self.required_lineage_hashes.contains(&hash) {
            self.required_lineage_hashes.push(hash);
        }
    }

    pub(super) fn push_dek_attribution(
        &mut self,
        document_id: String,
        epoch: u64,
        leaf_hash: String,
    ) {
        if let Ok(ep) = u32::try_from(epoch) {
            self.attribution_dek_leaves
                .push((document_id, ep, leaf_hash));
        }
    }
}

pub(super) struct AttachmentLeafInput<'a> {
    pub(super) organization_id: &'a str,
    pub(super) document_id: &'a str,
    pub(super) slot_id: &'a str,
    pub(super) blob_id: &'a str,
    pub(super) binding_id: &'a str,
    pub(super) previous_binding_id: Option<&'a str>,
    pub(super) event_type: TransparencyAttachmentEventType,
    pub(super) event_hash: &'a str,
    pub(super) document_manifest_hash: &'a str,
}

pub(super) fn proof_refusal(refusal: KeyingRefusal) -> SyncError {
    SyncError::TransparencyProofRefused(Box::new(refusal))
}

pub(super) fn shape_refusal(msg: &str) -> SyncError {
    proof_refusal(KeyingRefusal::verification(
        KeyingVerificationCode::InvalidShape,
        msg,
    ))
}

pub(super) fn req_str<'a>(obj: &'a Value, key: &str) -> Result<&'a str, SyncError> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| shape_refusal(&format!("transparency leaf missing string '{key}'")))
}

pub(super) fn opt_str<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

pub(super) fn req_u64(obj: &Value, key: &str) -> Result<u64, SyncError> {
    obj.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| shape_refusal(&format!("transparency leaf missing u64 '{key}'")))
}

pub(super) fn compute_signed_bundle_hash(signed_bundle: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(signed_bundle)?;
    let digest = read_artifact(Some(&art), "signedBundle", document_content_key_bundle_hash)
        .map_err(|err| shape_refusal(&err.to_string()))?
        .map_err(proof_refusal)?;
    Ok(hex_lower(&digest))
}

pub(super) fn compute_access_event_hash_from_value(event: &Value) -> Result<String, SyncError> {
    let art = artifact_from_json(event)?;
    let digest = read_artifact(Some(&art), "accessEvent", |val| {
        let ev = AccessEvent::normalize(val)?;
        access_event_hash(&ev)
    })
    .map_err(|err| shape_refusal(&err.to_string()))?
    .map_err(proof_refusal)?;
    Ok(hex_lower(&digest))
}

pub(super) fn resolve_prev_hash(
    explicit: Option<&str>,
    is_initial: bool,
    lineage_hash: &str,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<Option<String>, SyncError> {
    if let Some(prev) = explicit {
        return Ok(Some(prev.to_owned()));
    }
    if is_initial {
        return Ok(None);
    }
    let Some(env) = envelope else {
        return Err(proof_refusal(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            "server omitted transparencyProof required to resolve prevHash",
        )));
    };
    match env.prev_hash_hint_for_lineage(lineage_hash) {
        Some(Some(prev)) => Ok(Some(prev.to_owned())),
        Some(None) => Ok(None),
        None => Err(proof_refusal(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            "transparencyProof inclusion missing prevHash hint for successor leaf",
        ))),
    }
}

pub(super) fn push_root_identity_pop_leaf(
    out: &mut ExtractedObligation,
    pop: &Value,
) -> Result<(), SyncError> {
    let unsigned = UnsignedRootIdentityPop {
        user_id: req_str(pop, "userId")?.to_owned(),
        identity_trust_domain: req_str(pop, "identityTrustDomain")?.to_owned(),
        root_signing_key_fingerprint: req_str(pop, "rootSigningKeyFingerprint")?.to_owned(),
        root_recovery_key_fingerprint: req_str(pop, "rootRecoveryKeyFingerprint")?.to_owned(),
        identity_bundle_fingerprint: req_str(pop, "identityBundleFingerprint")?.to_owned(),
        signed_at: req_str(pop, "signedAt")?.to_owned(),
    };
    let stmt_hash = hex_lower(&unsigned.statement_hash().map_err(proof_refusal)?);
    let _ = out.push_leaf(TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: unsigned.user_id,
        root_signing_key_fingerprint: unsigned.root_signing_key_fingerprint,
        root_recovery_key_fingerprint: unsigned.root_recovery_key_fingerprint,
        identity_bundle_fingerprint: unsigned.identity_bundle_fingerprint,
        statement_hash: stmt_hash,
    }))?;
    Ok(())
}

pub(super) fn push_device_state_leaf_from_state(
    out: &mut ExtractedObligation,
    state: &Value,
    state_hash: &str,
) -> Result<(), SyncError> {
    let version = req_u64(state, "version")?;
    let prev_hash = opt_str(state, "prevStateHash").map(str::to_owned);
    let _ = out.push_leaf(TransparencyLeaf::UserDeviceStateHead(
        UserDeviceStateHeadLeaf {
            user_id: req_str(state, "userId")?.to_owned(),
            device_state_version: version,
            prev_hash,
            state_hash: state_hash.to_owned(),
            key_epoch: req_u64(state, "keyEpoch")?,
            user_encryption_key_fingerprint: req_str(state, "userEncryptionKeyFingerprint")?
                .to_owned(),
        },
    ))?;
    Ok(())
}

pub(super) fn push_principal_policy_leaf(
    out: &mut ExtractedObligation,
    org_id: &str,
    head_or_state: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    let principal_type = match req_str(head_or_state, "principalType")? {
        "organization" => ManagedPrincipalKind::Organization,
        "group" => ManagedPrincipalKind::Group,
        _ => return Err(shape_refusal("invalid principalType for transparency leaf")),
    };
    let principal_id = req_str(head_or_state, "principalId")?.to_owned();
    let policy_version = req_u64(head_or_state, "version")?;
    let state_hash = req_str(head_or_state, "stateHash")?.to_owned();
    let key_epoch = req_u64(head_or_state, "keyEpoch")?;
    let key_fingerprint = req_str(head_or_state, "keyFingerprint")?.to_owned();
    let prev_hash = resolve_prev_hash(
        opt_str(head_or_state, "prevStateHash"),
        policy_version == 1,
        &state_hash,
        envelope,
    )?;
    let _ = out.push_leaf(TransparencyLeaf::PrincipalPolicyHead(
        PrincipalPolicyHeadLeaf {
            organization_id: org_id.to_owned(),
            principal_type,
            principal_id,
            policy_version,
            prev_hash,
            key_epoch,
            state_hash,
            key_fingerprint,
        },
    ))?;
    Ok(())
}

pub(super) fn push_policy_evidence_leaves(
    out: &mut ExtractedObligation,
    org_id: &str,
    evidence: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    if let Some(org_head) = evidence.get("organization").and_then(|o| o.get("head"))
        && !org_head.is_null()
    {
        push_principal_policy_leaf(out, org_id, org_head, envelope)?;
    }
    if let Some(groups) = evidence.get("groups").and_then(Value::as_array) {
        for group in groups {
            if let Some(head) = group.get("head") {
                push_principal_policy_leaf(out, org_id, head, envelope)?;
            }
        }
    }
    if let Some(payloads) = evidence
        .get("organizationPayloads")
        .and_then(Value::as_array)
    {
        for payload in payloads {
            if let Some(reference) = payload.get("reference") {
                push_principal_policy_leaf(out, org_id, reference, envelope)?;
            }
        }
    }
    Ok(())
}

pub(super) fn push_manifest_bundle_leaf(
    out: &mut ExtractedObligation,
    bundle: &Value,
    expected_hash: Option<&str>,
) -> Result<(), SyncError> {
    let manifest_hash = match expected_hash {
        Some(h) => h,
        None => req_str(bundle, "manifestHash")?,
    };
    let state = bundle
        .get("state")
        .ok_or_else(|| shape_refusal("access manifest bundle missing state"))?;
    let organization_id = req_str(state, "organizationId")?.to_owned();
    let epoch = req_u64(state, "epoch")?;
    let prev_hash = opt_str(state, "previousManifestHash").map(str::to_owned);
    let (object_kind, object_id) = if let Some(cid) = opt_str(state, "containerId") {
        (TransparencyManifestObjectKind::Container, cid.to_owned())
    } else if let Some(did) = opt_str(state, "documentId") {
        (TransparencyManifestObjectKind::Document, did.to_owned())
    } else {
        return Err(shape_refusal(
            "access manifest state missing containerId/documentId",
        ));
    };
    let _ = out.push_leaf(TransparencyLeaf::AccessManifestHead(
        AccessManifestHeadLeaf {
            object_kind,
            object_id,
            organization_id,
            epoch,
            prev_hash,
            manifest_hash: manifest_hash.to_owned(),
        },
    ))?;
    Ok(())
}

pub(super) fn push_dek_bundle_leaf(
    out: &mut ExtractedObligation,
    signed_bundle: &Value,
    explicit_prev_hash: Option<&str>,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<String, SyncError> {
    let document_id = req_str(signed_bundle, "documentId")?.to_owned();
    let organization_id = req_str(signed_bundle, "organizationId")?.to_owned();
    let content_key_epoch = req_u64(signed_bundle, "contentKeyEpoch")?;
    let link_set_manifest_hash = req_str(signed_bundle, "linkSetManifestHash")?.to_owned();
    let content_key_commitment = req_str(signed_bundle, "contentKeyCommitment")?.to_owned();
    let bundle_hash = compute_signed_bundle_hash(signed_bundle)?;
    let prev_hash = resolve_prev_hash(
        explicit_prev_hash,
        content_key_epoch == 1,
        &bundle_hash,
        envelope,
    )?;
    let leaf_hash = out.push_leaf(TransparencyLeaf::DocumentContentKeyBundle(
        DocumentContentKeyBundleLeaf {
            document_id: document_id.clone(),
            organization_id,
            content_key_epoch,
            prev_hash,
            bundle_hash: bundle_hash.clone(),
            link_set_manifest_hash,
            content_key_commitment,
        },
    ))?;
    out.push_dek_attribution(document_id, content_key_epoch, leaf_hash);
    Ok(bundle_hash)
}

pub(super) fn push_attachment_leaf(
    out: &mut ExtractedObligation,
    input: &AttachmentLeafInput<'_>,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<(), SyncError> {
    let slot_id_hash =
        compute_attachment_slot_id_hash(input.organization_id, input.document_id, input.slot_id)
            .map_err(proof_refusal)?;
    let Some(env) = envelope else {
        out.requires_envelope = true;
        return Err(proof_refusal(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            "server omitted transparencyProof for attachment event",
        )));
    };
    let prev_hash = match env.prev_hash_hint_for_lineage(input.event_hash) {
        Some(prev) => prev.map(str::to_owned),
        None if input.previous_binding_id.is_none()
            && input.event_type == TransparencyAttachmentEventType::Bind =>
        {
            None
        }
        None => {
            return Err(proof_refusal(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "transparencyProof missing prevHash hint for attachment event",
            )));
        }
    };
    let _ = out.push_leaf(TransparencyLeaf::AttachmentBindingEvent(
        AttachmentBindingEventLeaf {
            organization_id: input.organization_id.to_owned(),
            document_id: input.document_id.to_owned(),
            slot_id_hash,
            blob_id: input.blob_id.to_owned(),
            binding_id: input.binding_id.to_owned(),
            previous_binding_id: input.previous_binding_id.map(str::to_owned),
            event_type: input.event_type,
            prev_hash,
            event_hash: input.event_hash.to_owned(),
            document_manifest_hash: input.document_manifest_hash.to_owned(),
        },
    ))?;
    Ok(())
}

/// Extracts all required transparency leaves and compact lineage commitments
/// for one 2xx JSON response on a transparency-wired route.
///
/// # Errors
/// Returns [`SyncError::TransparencyProofRefused`] on missing required fields
/// or missing `prevHash` hints when `envelope` is absent or incomplete.
#[inline(never)]
pub fn extract_transparency_obligation(
    route: TransparencyRouteKind,
    path_and_query: &str,
    req_body: Option<&Value>,
    resp_body: &Value,
    envelope: Option<&TransparencyProofEnvelope>,
) -> Result<ExtractedObligation, SyncError> {
    let mut out = ExtractedObligation::default();
    match route {
        TransparencyRouteKind::AuthUserIdentity
        | TransparencyRouteKind::AuthDeviceStateChain
        | TransparencyRouteKind::AuthDeviceStateCommit
        | TransparencyRouteKind::AuthDeviceStateKeys
        | TransparencyRouteKind::PrincipalPolicy
        | TransparencyRouteKind::PrincipalHistory
        | TransparencyRouteKind::PrincipalMemberEnvelopes
        | TransparencyRouteKind::OrgPolicyHistory
        | TransparencyRouteKind::OrgGroupPolicyCommit
        | TransparencyRouteKind::OrgGroupCreate
        | TransparencyRouteKind::OrgGroupDelete => {
            super::extract_principals::extract_auth_or_principal(
                &mut out,
                route,
                path_and_query,
                req_body,
                resp_body,
                envelope,
            )?;
        }
        TransparencyRouteKind::AuthRegister => {
            extract_provisioning(&mut out, req_body, resp_body, true, envelope)?;
        }
        TransparencyRouteKind::OrgCreate => {
            extract_provisioning(&mut out, req_body, resp_body, false, envelope)?;
        }
        TransparencyRouteKind::ContainerWriterProjectionsQuery => {
            extract_container_writer_projections(&mut out, resp_body, envelope)?;
        }
        TransparencyRouteKind::DocumentWriterProjectionsQuery => {
            extract_document_writer_projections(&mut out, resp_body, envelope)?;
        }
        TransparencyRouteKind::ContainerCreateWithMetadata => {
            extract_container_create_with_metadata(&mut out, req_body, resp_body, envelope)?;
        }
        TransparencyRouteKind::ContainerMutation => {
            extract_container_mutation(&mut out, req_body, resp_body, envelope)?;
        }
        TransparencyRouteKind::ContainerDelete => {
            extract_container_delete(&mut out, req_body, resp_body)?;
        }
        TransparencyRouteKind::ContainerKekLog => {
            extract_container_kek_log(&mut out, resp_body);
        }
        TransparencyRouteKind::DocumentCreate | TransparencyRouteKind::DocumentLinkSetMutation => {
            extract_document_create_link(&mut out, req_body, resp_body, envelope)?;
        }
        TransparencyRouteKind::DocumentSync => {
            extract_document_sync(&mut out, req_body, resp_body, envelope)?;
        }
        TransparencyRouteKind::DocumentPullsQuery => {
            extract_document_pulls(&mut out, resp_body, envelope)?;
        }
        TransparencyRouteKind::DocumentDekLog => {
            extract_document_dek_log(&mut out, resp_body, envelope)?;
        }
        TransparencyRouteKind::DocumentPurgeGet | TransparencyRouteKind::DocumentPurgePost => {
            extract_document_purge(&mut out, resp_body, envelope)?;
        }
        TransparencyRouteKind::BlobAttachmentBind => {
            extract_attachment_bind(&mut out, req_body, resp_body, envelope)?;
        }
        TransparencyRouteKind::BlobAttachmentDetach => {
            extract_attachment_detach(&mut out, req_body, resp_body, envelope)?;
        }
        TransparencyRouteKind::DocumentAttachmentsList => {
            let doc_id = path_segment(path_and_query, 1)
                .ok_or_else(|| shape_refusal("attachments path missing documentId"))?;
            extract_attachment_list(&mut out, doc_id, resp_body, envelope)?;
        }
    }
    Ok(out)
}
