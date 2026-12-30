//! Harvests authoritative canonical `v1` [`TransparencyLeaf`] records from
//! [`SimServer`] state and committed route mutations into [`SimTransparencyLog`].

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::document::document_content_key_bundle_hash;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::keying::read_artifact;
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, AttachmentBindingEventLeaf, DocumentContentKeyBundleLeaf,
    PrincipalPolicyHeadLeaf, PurgeProofLeaf, RootIdentityPopLeaf, TransparencyAttachmentEventType,
    TransparencyLeaf, TransparencyLeafKind, TransparencyManifestObjectKind,
    UnsignedRootIdentityPop, UserDeviceStateHeadLeaf, compute_attachment_slot_id_hash,
};
use tearleads_engine::sync::{artifact_from_json, hex_lower};
use tearleads_engine::transparency::TransparencyRouteKind;

use crate::server_types::{SimAttachmentBinding, SimServer, SimServerDocument};
use crate::transparency::log::SimTransparencyLog;

pub(crate) fn opt_str<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn hash_json_artifact(
    val: &Value,
    label: &'static str,
    hash_fn: fn(
        tearleads_core::keying::JsValue<'_>,
    ) -> tearleads_core::keying::KeyingResult<[u8; 32]>,
) -> Option<String> {
    let art = artifact_from_json(val).ok()?;
    let digest = read_artifact(Some(&art), label, hash_fn).ok()?.ok()?;
    Some(hex_lower(&digest))
}

pub(crate) fn compute_device_state_hash(state: &Value) -> Option<String> {
    hash_json_artifact(state, "userDeviceState", |v| {
        UserDeviceState::normalize_signed(v)?.0.hash()
    })
}

pub(crate) fn compute_dek_bundle_hash(signed_bundle: &Value) -> Option<String> {
    hash_json_artifact(
        signed_bundle,
        "signedBundle",
        document_content_key_bundle_hash,
    )
}

pub(crate) fn compute_access_event_hash(event: &Value) -> Option<String> {
    hash_json_artifact(event, "accessEvent", |v| {
        access_event_hash(&AccessEvent::normalize(v)?)
    })
}

pub(crate) fn compute_root_pop_statement_hash(pop: &Value) -> Option<String> {
    let unsigned = UnsignedRootIdentityPop {
        user_id: opt_str(pop, "userId")?.to_owned(),
        identity_trust_domain: opt_str(pop, "identityTrustDomain")?.to_owned(),
        root_signing_key_fingerprint: opt_str(pop, "rootSigningKeyFingerprint")?.to_owned(),
        root_recovery_key_fingerprint: opt_str(pop, "rootRecoveryKeyFingerprint")?.to_owned(),
        identity_bundle_fingerprint: opt_str(pop, "identityBundleFingerprint")?.to_owned(),
        signed_at: opt_str(pop, "signedAt")?.to_owned(),
    };
    Some(hex_lower(&unsigned.statement_hash().ok()?))
}

fn manifest_leaf_from_bundle(
    bundle: &Value,
    fallback_hash: Option<&str>,
) -> Option<TransparencyLeaf> {
    let manifest_hash = fallback_hash
        .or_else(|| opt_str(bundle, "manifestHash"))?
        .to_owned();
    let manifest = bundle.get("manifest").filter(|v| v.is_object());
    let state = bundle.get("state").filter(|v| v.is_object());
    let src = manifest.or(state)?;
    let organization_id = opt_str(src, "organizationId")?.to_owned();
    let epoch = src.get("epoch").and_then(Value::as_u64)?;
    let prev_hash = opt_str(src, "previousManifestHash").map(str::to_owned);
    let (object_kind, object_id) = if let Some(m) = manifest {
        let kind = match opt_str(m, "objectKind")? {
            "container" => TransparencyManifestObjectKind::Container,
            "document" => TransparencyManifestObjectKind::Document,
            _ => return None,
        };
        (kind, opt_str(m, "objectId")?.to_owned())
    } else if let Some(cid) = state.and_then(|s| opt_str(s, "containerId")) {
        (TransparencyManifestObjectKind::Container, cid.to_owned())
    } else {
        let did = state.and_then(|s| opt_str(s, "documentId"))?;
        (TransparencyManifestObjectKind::Document, did.to_owned())
    };
    Some(TransparencyLeaf::AccessManifestHead(
        AccessManifestHeadLeaf {
            object_kind,
            object_id,
            organization_id,
            epoch,
            prev_hash,
            manifest_hash,
        },
    ))
}

/// Synchronizes all canonical server objects (accounts, device chains, org
/// policies, manifest bundles, DEK epochs, attachment bindings, and purge
/// proofs) plus any just-committed route event into `log`.
pub(crate) fn harvest_server_state_and_route(
    srv: &mut SimServer,
    route: TransparencyRouteKind,
    req_body: Option<&Value>,
    resp_body: &Value,
) {
    let mut pending_leaves = Vec::new();
    collect_account_leaves(srv, &mut pending_leaves);
    collect_org_policy_leaves(srv, &mut pending_leaves);
    collect_projection_and_doc_leaves(srv, &mut pending_leaves);

    let Some(state) = srv.transparency.as_mut() else {
        return;
    };
    for leaf in &pending_leaves {
        if state.log.append_leaf(leaf).is_err() {
            state.audit.internal_proof_errors = state.audit.internal_proof_errors.saturating_add(1);
        }
    }
    harvest_route_attachment_event(&mut state.log, &mut state.audit, route, req_body, resp_body);
    harvest_seeded_attachment_bindings(&srv.bindings_by_doc, &mut state.log, &mut state.audit);
}

fn collect_account_leaves(srv: &SimServer, out: &mut Vec<TransparencyLeaf>) {
    for account in srv.accounts.values() {
        if let Some(pop) = account
            .identity
            .get("rootIdentityPop")
            .filter(|v| v.is_object())
            && let Some(stmt_hash) = compute_root_pop_statement_hash(pop)
            && let (Some(uid), Some(sfp), Some(rfp), Some(bfp)) = (
                opt_str(pop, "userId"),
                opt_str(pop, "rootSigningKeyFingerprint"),
                opt_str(pop, "rootRecoveryKeyFingerprint"),
                opt_str(pop, "identityBundleFingerprint"),
            )
        {
            out.push(TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
                user_id: uid.to_owned(),
                root_signing_key_fingerprint: sfp.to_owned(),
                root_recovery_key_fingerprint: rfp.to_owned(),
                identity_bundle_fingerprint: bfp.to_owned(),
                statement_hash: stmt_hash,
            }));
        }
        for link in &account.chain.links {
            let Some(st) = link.get("state").filter(|v| v.is_object()) else {
                continue;
            };
            if let (Some(sh), Some(uid), Some(ver), Some(ep), Some(fp)) = (
                compute_device_state_hash(st),
                opt_str(st, "userId"),
                st.get("version").and_then(Value::as_u64),
                st.get("keyEpoch").and_then(Value::as_u64),
                opt_str(st, "userEncryptionKeyFingerprint"),
            ) {
                out.push(TransparencyLeaf::UserDeviceStateHead(
                    UserDeviceStateHeadLeaf {
                        user_id: uid.to_owned(),
                        device_state_version: ver,
                        prev_hash: opt_str(st, "prevStateHash").map(str::to_owned),
                        state_hash: sh,
                        key_epoch: ep,
                        user_encryption_key_fingerprint: fp.to_owned(),
                    },
                ));
            }
        }
    }
}

fn collect_org_policy_leaves(srv: &SimServer, out: &mut Vec<TransparencyLeaf>) {
    for (org_id, rm) in &srv.org_read_models {
        for chain in [
            rm.org_versions.as_slice(),
            rm.admin_versions.as_slice(),
            rm.member_versions.as_slice(),
        ] {
            for ver in chain {
                let principal_type = match ver.head.principal_type.as_str() {
                    "organization" => ManagedPrincipalKind::Organization,
                    "group" => ManagedPrincipalKind::Group,
                    _ => continue,
                };
                out.push(TransparencyLeaf::PrincipalPolicyHead(
                    PrincipalPolicyHeadLeaf {
                        organization_id: org_id.clone(),
                        principal_type,
                        principal_id: ver.head.principal_id.clone(),
                        policy_version: ver.head.version,
                        prev_hash: opt_str(&ver.state_json, "prevStateHash").map(str::to_owned),
                        key_epoch: ver.head.key_epoch,
                        state_hash: ver.head.state_hash.clone(),
                        key_fingerprint: ver.head.key_fingerprint.clone(),
                    },
                ));
            }
        }
    }
}

fn collect_projection_and_doc_leaves(srv: &SimServer, out: &mut Vec<TransparencyLeaf>) {
    for proj in srv
        .projections
        .containers
        .values()
        .chain(srv.projections.documents.values())
    {
        for (mh, bundle) in &proj.bundles {
            if let Some(leaf) = manifest_leaf_from_bundle(bundle, Some(mh)) {
                out.push(leaf);
            }
        }
    }
    for (doc_id, doc) in &srv.documents {
        collect_doc_dek_leaves(srv, doc_id, doc, out);
        if let Some(proof) = doc.purge_proof.as_ref() {
            collect_purge_proof_leaves(proof, out);
        }
    }
}

fn collect_doc_dek_leaves(
    srv: &SimServer,
    doc_id: &str,
    doc: &SimServerDocument,
    out: &mut Vec<TransparencyLeaf>,
) {
    let mut bundles: Vec<&Value> = doc.historical_content_key_bundles.iter().collect();
    if let Some(cur) = srv
        .projections
        .documents
        .get(doc_id)
        .and_then(|p| p.projection.get("contentKeyBundle"))
        .filter(|v| v.is_object())
    {
        let cur_ep = cur.get("contentKeyEpoch").and_then(Value::as_u64);
        if !bundles
            .iter()
            .any(|b| b.get("contentKeyEpoch").and_then(Value::as_u64) == cur_ep)
        {
            bundles.push(cur);
        }
    }
    bundles.sort_by_key(|b| {
        b.get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .unwrap_or(0)
    });
    let mut prev_bundle_hash: Option<String> = None;
    for bundle in bundles {
        let Some(sb) = bundle.get("signedBundle").filter(|v| v.is_object()) else {
            continue;
        };
        if let (Some(bh), Some(did), Some(org), Some(ep), Some(mh), Some(comm)) = (
            compute_dek_bundle_hash(sb),
            opt_str(sb, "documentId"),
            opt_str(sb, "organizationId"),
            sb.get("contentKeyEpoch").and_then(Value::as_u64),
            opt_str(sb, "linkSetManifestHash"),
            opt_str(sb, "contentKeyCommitment"),
        ) {
            let prev_hash = (ep != 1).then(|| prev_bundle_hash.clone()).flatten();
            out.push(TransparencyLeaf::DocumentContentKeyBundle(
                DocumentContentKeyBundleLeaf {
                    document_id: did.to_owned(),
                    organization_id: org.to_owned(),
                    content_key_epoch: ep,
                    prev_hash,
                    bundle_hash: bh.clone(),
                    link_set_manifest_hash: mh.to_owned(),
                    content_key_commitment: comm.to_owned(),
                },
            ));
            prev_bundle_hash = Some(bh);
        }
    }
}

fn collect_purge_proof_leaves(proof: &Value, out: &mut Vec<TransparencyLeaf>) {
    if let (Some(doc_id), Some(prev_hash), Some(event_hash), Some(org_id)) = (
        opt_str(proof, "documentId"),
        proof
            .pointer("/documentManifest/manifestHash")
            .and_then(Value::as_str),
        proof
            .pointer("/purgeEvent/eventHash")
            .and_then(Value::as_str),
        proof
            .pointer("/purgeEvent/event/organizationId")
            .and_then(Value::as_str),
    ) {
        out.push(TransparencyLeaf::PurgeProof(PurgeProofLeaf {
            object_kind: TransparencyManifestObjectKind::Document,
            object_id: doc_id.to_owned(),
            organization_id: org_id.to_owned(),
            prev_hash: prev_hash.to_owned(),
            event_hash: event_hash.to_owned(),
            source_container_id: None,
        }));
    }
    let mut push_manifest = |v: &Value| {
        if let Some(leaf) = manifest_leaf_from_bundle(v, None) {
            out.push(leaf);
        }
    };
    if let Some(m) = proof.get("documentManifest") {
        push_manifest(m);
    }
    for key in [
        "authorizingContainerPath",
        "documentManifestPredecessors",
        "documentContainerManifestHistory",
    ] {
        for item in proof
            .get(key)
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice)
        {
            push_manifest(item);
        }
    }
    for path in proof
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
    {
        for item in path.as_array().map_or(&[][..], Vec::as_slice) {
            push_manifest(item);
        }
    }
}

fn harvest_route_attachment_event(
    log: &mut SimTransparencyLog,
    audit: &mut crate::transparency::SimTransparencyAudit,
    route: TransparencyRouteKind,
    req_body: Option<&Value>,
    resp_body: &Value,
) {
    let (event_type, org_id, event_hash, doc_mh, prev_binding) = match route {
        TransparencyRouteKind::BlobAttachmentBind => {
            let org = req_body
                .and_then(|r| r.pointer("/event/organizationId"))
                .and_then(Value::as_str);
            (
                TransparencyAttachmentEventType::Bind,
                org,
                opt_str(resp_body, "eventHash").map(str::to_owned),
                opt_str(resp_body, "documentManifestHash"),
                opt_str(resp_body, "previousBindingId"),
            )
        }
        TransparencyRouteKind::BlobAttachmentDetach => {
            let ev = req_body.and_then(|r| r.get("event"));
            (
                TransparencyAttachmentEventType::Detach,
                ev.and_then(|e| opt_str(e, "organizationId")),
                ev.and_then(compute_access_event_hash),
                req_body
                    .and_then(|r| r.pointer("/body/documentManifestHash"))
                    .and_then(Value::as_str),
                None,
            )
        }
        _ => return,
    };
    if let (
        Some(org_id),
        Some(eh),
        Some(doc_mh),
        Some(doc_id),
        Some(slot_id),
        Some(blob_id),
        Some(binding_id),
    ) = (
        org_id,
        event_hash.as_deref(),
        doc_mh,
        opt_str(resp_body, "documentId"),
        opt_str(resp_body, "slotId"),
        opt_str(resp_body, "blobId"),
        opt_str(resp_body, "bindingId"),
    ) {
        record_attachment_leaf(
            log,
            audit,
            &AttachmentRecordInput {
                org_id,
                doc_id,
                slot_id,
                blob_id,
                binding_id,
                previous_binding_id: prev_binding,
                event_type,
                event_hash: eh,
                doc_manifest_hash: doc_mh,
            },
        );
    }
}

fn harvest_seeded_attachment_bindings(
    bindings_by_doc: &BTreeMap<String, BTreeMap<String, SimAttachmentBinding>>,
    log: &mut SimTransparencyLog,
    audit: &mut crate::transparency::SimTransparencyAudit,
) {
    for b in bindings_by_doc.values().flat_map(BTreeMap::values) {
        if let (Some(org_id), Some(event_hash)) = (
            opt_str(&b.blob_kek_targets, "organizationId"),
            opt_str(&b.binding_event, "eventHash"),
        ) {
            record_attachment_leaf(
                log,
                audit,
                &AttachmentRecordInput {
                    org_id,
                    doc_id: &b.document_id,
                    slot_id: &b.slot_id,
                    blob_id: &b.blob_id,
                    binding_id: &b.binding_id,
                    previous_binding_id: b.previous_binding_id.as_deref(),
                    event_type: TransparencyAttachmentEventType::Bind,
                    event_hash,
                    doc_manifest_hash: &b.document_manifest_hash,
                },
            );
        }
    }
}

struct AttachmentRecordInput<'a> {
    org_id: &'a str,
    doc_id: &'a str,
    slot_id: &'a str,
    blob_id: &'a str,
    binding_id: &'a str,
    previous_binding_id: Option<&'a str>,
    event_type: TransparencyAttachmentEventType,
    event_hash: &'a str,
    doc_manifest_hash: &'a str,
}

fn record_attachment_leaf(
    log: &mut SimTransparencyLog,
    audit: &mut crate::transparency::SimTransparencyAudit,
    input: &AttachmentRecordInput<'_>,
) {
    let kind = TransparencyLeafKind::AttachmentBindingEvent;
    if log.lookup_commitment(kind, input.event_hash).is_some() {
        return;
    }
    let Ok(slot_id_hash) =
        compute_attachment_slot_id_hash(input.org_id, input.doc_id, input.slot_id)
    else {
        audit.internal_proof_errors = audit.internal_proof_errors.saturating_add(1);
        return;
    };
    let slot_key = (
        input.org_id.to_owned(),
        input.doc_id.to_owned(),
        slot_id_hash.clone(),
    );
    let leaf = TransparencyLeaf::AttachmentBindingEvent(AttachmentBindingEventLeaf {
        event_type: input.event_type,
        event_hash: input.event_hash.to_owned(),
        prev_hash: log.last_attachment_event_hash.get(&slot_key).cloned(),
        document_manifest_hash: input.doc_manifest_hash.to_owned(),
        organization_id: input.org_id.to_owned(),
        document_id: input.doc_id.to_owned(),
        slot_id_hash,
        blob_id: input.blob_id.to_owned(),
        binding_id: input.binding_id.to_owned(),
        previous_binding_id: input.previous_binding_id.map(str::to_owned),
    });
    if log.append_leaf(&leaf).is_ok() {
        let _ = log
            .last_attachment_event_hash
            .insert(slot_key, input.event_hash.to_owned());
    } else {
        audit.internal_proof_errors = audit.internal_proof_errors.saturating_add(1);
    }
}
