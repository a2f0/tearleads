//! Document creation (`POST /documents`) for
//! [`super::executor::DefaultSyncLaneExecutor`].

use std::collections::BTreeMap;

use loro::LoroDoc;
use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use zeroize::Zeroizing;

use crate::crdt::{encode_base64, encode_version_vector, export_updates_since};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};

use super::SyncError;
use super::crypto_dek::derive_document_content_key_commitment;
use super::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use super::document_stale_heal_support::req_field;
use super::document_write::{
    DocumentCreatePlanExpectation, create_document_on_server, random_uuid_v4,
};
use super::executor::{CreatedDocumentResult, DefaultSyncLaneExecutor};
use super::executor_trust::fetch_and_verify_container_projection;
use super::http::SyncHttpClient;
use super::mutations::author::{
    AccessEventSignInput, ContainerMutationAuthor, GroupPrincipalPolicyRef,
    derive_document_link_set_manifest_from_state, sign_access_event,
};
use super::projections_citations::{
    HeldProjectionCitations, compute_access_manifest_bundle_digest,
    to_served_access_manifest_bundle,
};

struct VerifiedTargetContainer {
    org_id: String,
    ctr_mh: String,
    ctr_ke_id: String,
    ctr_ke: u32,
    ctr_pk: String,
    dep_hashes: Vec<String>,
    target_path_refs: Vec<Value>,
}

struct SignedDocumentCreatePlan {
    document_id: String,
    document_dek: Zeroizing<[u8; 32]>,
    event_hash: String,
    manifest_hash: String,
    target_hash: String,
    bundle_digest: String,
    served_bundle: Value,
    request: Value,
}

/// Creates a regular encrypted document linked to `container_id` via `POST /documents`,
/// verifying the target container projection, persisting local SQLite state, and
/// optionally queueing initial `LoroDoc` content for sync.
#[allow(clippy::too_many_arguments)]
pub(super) fn create_document_in_container<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    container_id: &str,
    initial_doc: Option<&LoroDoc>,
    now_iso: &str,
) -> Result<CreatedDocumentResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let ctr_proj = fetch_and_verify_container_projection(
        exec,
        storage,
        client,
        held_citations,
        container_id,
        now_iso,
    )?;
    let target = extract_target_container(&ctr_proj)?;
    let plan = build_document_create_plan(rng, exec.author(), container_id, &target, now_iso)?;
    let ack = create_document_on_server(
        storage,
        client,
        &plan.request,
        &DocumentCreatePlanExpectation {
            expected_document_id: &plan.document_id,
            expected_content_key_epoch: 1,
            expected_bundle_digest: &plan.bundle_digest,
            expected_event_hash: &plan.event_hash,
            expected_manifest_hash: &plan.manifest_hash,
            expected_target_hash: &plan.target_hash,
            expected_seed_update_id: None,
        },
        None,
    )?;
    let served_str = serde_json::to_string(&plan.served_bundle)
        .map_err(|e| SyncError::Protocol(format!("failed to serialize doc served bundle: {e}")))?;
    held_citations.insert_served_bundle(plan.served_bundle);
    let effective_access = derive_effective_access_from_verified_path(
        &ctr_proj,
        &exec.author().signer_user_id,
        exec.group_policies(),
    );
    persist_created_document(
        storage,
        rng,
        app_kind,
        local_id,
        container_id,
        &target.org_id,
        &plan.document_id,
        &plan.manifest_hash,
        &plan.bundle_digest,
        &served_str,
        effective_access,
        initial_doc,
        now_iso,
    )?;
    Ok(CreatedDocumentResult {
        ack,
        local_id: local_id.to_owned(),
        document_dek: plan.document_dek,
        organization_id: target.org_id,
        container_id: container_id.to_owned(),
    })
}

fn extract_target_container(ctr_proj: &Value) -> Result<VerifiedTargetContainer, SyncError> {
    let path = ctr_proj
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::Protocol("container projection missing path".to_owned()))?;
    let leaf_m = path
        .last()
        .ok_or_else(|| SyncError::Protocol("container projection empty path".to_owned()))?;
    let leaf_k = ctr_proj
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|a| a.last())
        .ok_or_else(|| SyncError::Protocol("container projection missing leaf KEK".to_owned()))?;
    let leaf_state = leaf_m
        .get("state")
        .ok_or_else(|| SyncError::Protocol("container leaf missing state".to_owned()))?;
    let ctr_ke = u32::try_from(
        leaf_k
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::Protocol("container leaf KEK missing epoch".to_owned()))?,
    )
    .map_err(|_| SyncError::Protocol("containerKeyEpoch exceeds u32".to_owned()))?;
    let mut dep_hashes = Vec::with_capacity(path.len());
    let mut target_path_refs = Vec::with_capacity(path.len());
    for node in path {
        let mh = req_field(node, "manifestHash", "container path bundle")?;
        let cid = req_field(
            node.get("state")
                .ok_or_else(|| SyncError::Protocol("path missing state".to_owned()))?,
            "containerId",
            "container path state",
        )?;
        dep_hashes.push(mh.to_owned());
        target_path_refs.push(json!({ "containerId": cid, "manifestHash": mh }));
    }
    Ok(VerifiedTargetContainer {
        org_id: req_field(leaf_state, "organizationId", "container leaf state")?.to_owned(),
        ctr_mh: req_field(leaf_m, "manifestHash", "container leaf manifest")?.to_owned(),
        ctr_ke_id: req_field(leaf_k, "containerKeyEpochId", "container leaf KEK")?.to_owned(),
        ctr_ke,
        ctr_pk: req_field(leaf_state, "containerKeyPublicKey", "container leaf state")?.to_owned(),
        dep_hashes,
        target_path_refs,
    })
}

fn build_document_create_plan<R: RngPort + ?Sized>(
    rng: &mut R,
    author: &ContainerMutationAuthor,
    container_id: &str,
    target: &VerifiedTargetContainer,
    now_iso: &str,
) -> Result<SignedDocumentCreatePlan, SyncError> {
    let document_id = random_uuid_v4(rng)?;
    let mut document_dek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *document_dek)?;
    let commitment = derive_document_content_key_commitment(&document_id, 1, &document_dek)?;
    let env = wrap_document_dek_for_container(
        rng,
        &DocumentDekWrapTarget {
            document_id: &document_id,
            content_key_epoch: 1,
            container_id,
            container_manifest_hash: &target.ctr_mh,
            container_key_epoch_id: &target.ctr_ke_id,
            container_key_epoch: target.ctr_ke,
            container_public_key_b64: &target.ctr_pk,
        },
        &document_dek,
    )?;
    let target_hash =
        compute_document_content_key_target_hash(&Value::Array(vec![env.target_ref_json()]))?;
    let body = json!({
        "blobRewraps": [],
        "eventType": "document.link",
        "containerId": container_id,
        "containerManifestHash": target.ctr_mh,
    });
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: &document_id,
            organization_id: &target.org_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &target.dep_hashes,
            body: &body,
            event_id: &event_id,
            signed_at: now_iso,
        },
        author,
    )?;
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": document_id,
        "organizationId": target.org_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": signed.event_hash,
        "linkedContainerIds": [container_id],
    }))?;
    let mut sorted_deps = target.dep_hashes.clone();
    sorted_deps.sort();
    sorted_deps.dedup();
    let signed_bundle = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1,
            "documentId": document_id,
            "organizationId": target.org_id,
            "linkSetManifestHash": derived.manifest_hash,
            "openingContainerManifestHashes": [target.ctr_mh],
            "authorizingManifestHashes": sorted_deps,
            "contentKeyEpoch": 1,
            "contentKeyCommitment": commitment,
            "predecessorBridgeHash": Value::Null,
            "sealedKeyringHash": Value::Null,
            "signerUserId": author.signer_user_id,
            "signerDeviceId": author.signer_device_id,
            "signerKeyFingerprint": author.signer_key_fingerprint(),
            "signedAt": now_iso,
        }),
        &author.signer_secret_key,
    )?;
    assemble_create_plan_request(
        document_id,
        document_dek,
        &commitment,
        target_hash,
        &env.to_json(),
        &body,
        &signed.event,
        signed.event_hash,
        &derived.manifest,
        derived.manifest_hash,
        &derived.state,
        &signed_bundle.signed_bundle,
        &target.target_path_refs,
    )
}

#[allow(clippy::too_many_arguments)]
fn assemble_create_plan_request(
    document_id: String,
    document_dek: Zeroizing<[u8; 32]>,
    commitment: &str,
    target_hash: String,
    envelope_json: &Value,
    body: &Value,
    event: &Value,
    event_hash: String,
    manifest: &Value,
    manifest_hash: String,
    state: &Value,
    signed_bundle: &Value,
    target_path_refs: &[Value],
) -> Result<SignedDocumentCreatePlan, SyncError> {
    let manifest_bundle = json!({
        "event": { "body": body, "event": event, "eventHash": event_hash },
        "manifest": manifest,
        "manifestHash": manifest_hash,
        "state": state,
    });
    let served_bundle = to_served_access_manifest_bundle(&manifest_bundle)?;
    let bundle_digest = compute_access_manifest_bundle_digest(&served_bundle)?;
    let request = json!({
        "body": body,
        "event": event,
        "expectedManifestHash": manifest_hash,
        "targetContainerPathRefs": target_path_refs,
        "contentKeyBundle": {
            "contentKeyCommitment": commitment,
            "contentKeyEpoch": 1,
            "linkSetManifestHash": manifest_hash,
            "predecessorBridge": Value::Null,
            "sealedKeyring": Value::Null,
            "signedBundle": signed_bundle,
            "targetHash": target_hash,
            "targets": [envelope_json],
        },
    });
    Ok(SignedDocumentCreatePlan {
        document_id,
        document_dek,
        event_hash,
        manifest_hash,
        target_hash,
        bundle_digest,
        served_bundle,
        request,
    })
}

fn derive_effective_access_from_verified_path(
    ctr_proj: &Value,
    user_id: &str,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
) -> &'static str {
    let mut rank: u8 = 0;
    if let Some(path) = ctr_proj.get("path").and_then(Value::as_array) {
        for bundle in path {
            let Some(grants) = bundle
                .get("state")
                .and_then(|s| s.get("directGrants"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for grant in grants {
                let stype = grant.get("subjectType").and_then(Value::as_str);
                let sid = grant.get("subjectId").and_then(Value::as_str);
                let matches = match (stype, sid) {
                    (Some("user"), Some(uid)) => uid == user_id,
                    (Some("group"), Some(gid)) => group_policies
                        .get(gid)
                        .is_some_and(|p| p.member_user_ids.iter().any(|m| m == user_id)),
                    _ => false,
                };
                if !matches {
                    continue;
                }
                match grant.get("accessLevel").and_then(Value::as_str) {
                    Some("admin") => rank = rank.max(2),
                    Some("write") => rank = rank.max(1),
                    _ => {}
                }
            }
        }
    }
    match rank {
        2 => "admin",
        1 => "write",
        _ => "read",
    }
}

#[allow(clippy::too_many_arguments)]
fn persist_created_document<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    app_kind: &str,
    local_id: &str,
    container_id: &str,
    org_id: &str,
    document_id: &str,
    manifest_hash: &str,
    bundle_digest: &str,
    served_str: &str,
    effective_access_level: &str,
    initial_doc: Option<&LoroDoc>,
    now_iso: &str,
) -> Result<(), SyncError> {
    let queued_uid = initial_doc.map(|_| random_uuid_v4(rng)).transpose()?;
    let initial_bytes = initial_doc
        .map(|d| export_updates_since(d, None).map(Zeroizing::new))
        .transpose()?;
    let initial_vv = initial_doc.map(encode_version_vector).unwrap_or_default();
    run_in_savepoint(storage, "persist_created_doc", |tx| {
        let _ = advance_access_manifest_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: org_id.to_owned(),
                object_id: document_id.to_owned(),
                epoch: 1,
                manifest_hash: manifest_hash.to_owned(),
                updated_at: now_iso.to_owned(),
            },
        )?;
        write_verified_manifest_bundles(
            tx,
            &[VerifiedAccessManifestBundle {
                manifest_hash: manifest_hash.to_owned(),
                organization_id: org_id.to_owned(),
                object_kind: "document".to_owned(),
                object_id: document_id.to_owned(),
                epoch: 1,
                bundle_json: served_str.to_owned(),
                bundle_digest: bundle_digest.to_owned(),
                verified_at: now_iso.to_owned(),
            }],
            now_iso,
        )?;
        let _ = upsert_document(
            tx,
            &DocumentRecord {
                app_kind: app_kind.to_owned(),
                local_id: local_id.to_owned(),
                document_id: Some(document_id.to_owned()),
                access_epoch: 1,
                access_state_hash: Some(manifest_hash.to_owned()),
                effective_access_level: effective_access_level.to_owned(),
                last_commit_lsn: None,
                pending_base_version: None,
                pull_continuation: None,
                peer_salt: None,
                committed_version: None,
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: initial_vv.clone(),
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: now_iso.to_owned(),
            },
        )?;
        replace_document_container_links(tx, document_id, &[container_id], now_iso)?;
        if let (Some(uid), Some(bytes), Some(doc)) =
            (queued_uid.as_deref(), initial_bytes.as_deref(), initial_doc)
        {
            append_history_updates(
                tx,
                &[DocumentHistoryUpdate {
                    id: format!("local:{uid}"),
                    app_kind: app_kind.to_owned(),
                    local_id: local_id.to_owned(),
                    update_data: encode_base64(bytes),
                    created_at: now_iso.to_owned(),
                    state: HistoryUpdateState::QueuedLocal {
                        update_id: uid.to_owned(),
                        rekey_count: 0,
                        partial: None,
                    },
                }],
            )?;
            let _ = materialize_document_projections(
                tx,
                doc,
                &DocumentMaterializationInput {
                    local_id,
                    document_id: Some(document_id),
                    container_id: Some(container_id),
                    organization_id: Some(org_id),
                    icon: None,
                    updated_at: now_iso,
                },
            )?;
        }
        Ok(())
    })?;
    Ok(())
}
