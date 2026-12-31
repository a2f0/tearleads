use serde_json::{Value, json};
use tearleads_engine::blobs::{PureRustBulkCrypto, SliceBlobSource};
use tearleads_engine::sync::attachments::{
    AttachmentEventSignInput, AttachmentEventSigner, BlobAccessManifestInput,
    BlobContentKeyTargetRef, BlobWriteHeaderSignInput, compute_blob_access_manifest_hash,
    compute_blob_target_hash, prepare_blob_encryption, sign_blob_attachment_bind_event,
    sign_blob_attachment_write_header, wrap_blob_content_key_targets,
};
use tearleads_engine::sync::ids::{BlobId, OrganizationId};
use tearleads_host::clock_rng::NativeRng;

use crate::error::CliError;
use crate::online_sync_mock_crypto::{
    BLOB_ATT_ID, BuiltContainer, CryptoFixture, NOW, ORG_PAUSED, ORG_PERSONAL, ORG_TEAM, USER_ID,
};
use crate::online_sync_mock_docs::BuiltDoc;

pub(crate) fn memberships_payload() -> Value {
    json!({
        "memberships": [
            {
                "organizationId": ORG_PERSONAL, "name": "Personal",
                "isPersonalOrganizationOwner": true,
                "syncPaused": false, "leaveRequestedAt": Value::Null,
            },
            {
                "organizationId": ORG_TEAM, "name": "Team",
                "isPersonalOrganizationOwner": false,
                "syncPaused": false, "leaveRequestedAt": Value::Null,
            },
            {
                "organizationId": ORG_PAUSED, "name": "Paused Org",
                "isPersonalOrganizationOwner": false,
                "syncPaused": true, "leaveRequestedAt": Value::Null,
            },
        ]
    })
}

pub(crate) struct BuiltAttachment {
    pub(crate) list_json: Value,
    pub(crate) download_meta: Value,
    pub(crate) encrypted_bytes: Vec<u8>,
}

fn mock_blob_manifest_hash(
    doc: &BuiltDoc,
    ctr: &BuiltContainer,
    binding_id: &str,
    target_hash: &str,
) -> Result<String, CliError> {
    let active = [binding_id.to_owned()];
    Ok(compute_blob_access_manifest_hash(
        &BlobAccessManifestInput {
            blob_id: BlobId::new(BLOB_ATT_ID),
            organization_id: OrganizationId::new(&doc.org_id),
            active_binding_ids: &active,
            document_manifest_hashes: std::slice::from_ref(&doc.manifest_hash),
            linked_container_manifest_hashes: std::slice::from_ref(&ctr.manifest_hash),
            linked_container_key_epoch_ids: std::slice::from_ref(&ctr.kek_epoch_id),
            blob_key_target_hash: target_hash,
        },
    )?)
}

pub(crate) fn build_signed_attachment(
    fx: &CryptoFixture,
    ctr: &BuiltContainer,
    auth_hashes: &[String],
    doc: &BuiltDoc,
    slot_id: &str,
    plaintext: &[u8],
) -> Result<BuiltAttachment, CliError> {
    let crypto = PureRustBulkCrypto;
    let mut rng = NativeRng;
    let content_key = [0x99_u8; 32];
    let source = SliceBlobSource(plaintext);
    let plan = prepare_blob_encryption(
        &crypto,
        &doc.org_id,
        BLOB_ATT_ID,
        1,
        &content_key,
        &[0x44_u8; 12],
        &source,
    )?;
    let encrypted_bytes = plan.encrypt_transport_part(&crypto, &source, 0)?;
    let binding_id = "bind-att-1";
    let targets = vec![BlobContentKeyTargetRef {
        binding_id: binding_id.to_owned(),
        document_id: doc.id.clone(),
        container_id: ctr.id.clone(),
        container_manifest_hash: ctr.manifest_hash.clone(),
        container_key_epoch_id: ctr.kek_epoch_id.clone(),
        container_key_epoch: 1,
    }];
    let target_hash = compute_blob_target_hash(&targets)?;
    let blob_mh = mock_blob_manifest_hash(doc, ctr, binding_id, &target_hash)?;
    let mut pks = tearleads_core::canonical::StringMap::new();
    let _ = pks.insert(ctr.kek_epoch_id.clone(), ctr.kek_pk.clone());
    let wrapped =
        wrap_blob_content_key_targets(&mut rng, BLOB_ATT_ID, 1, &content_key, &targets, &pks)?;
    let signer_device_id = fx.device_signer_id()?;
    let signer = AttachmentEventSigner {
        signer_user_id: USER_ID,
        signer_device_id: &signer_device_id,
        signer_public_key: &fx.dev_sign_pk,
        signer_secret_key: &fx.dev_sign_sk,
    };
    let bind_ev = sign_blob_attachment_bind_event(
        &mut rng,
        &signer,
        &AttachmentEventSignInput {
            event_id: "ev-bind-att-1",
            organization_id: &doc.org_id,
            binding_id,
            blob_id: BLOB_ATT_ID,
            document_id: &doc.id,
            slot_id,
            document_manifest_hash: &doc.manifest_hash,
            authorizing_container_manifest_hashes: auth_hashes,
            signed_at: NOW,
        },
        None,
    )?;
    let hdr = sign_blob_attachment_write_header(
        &mut rng,
        &signer,
        &BlobWriteHeaderSignInput {
            organization_id: &doc.org_id,
            blob_id: BLOB_ATT_ID,
            blob_access_manifest_hash: &blob_mh,
            content_key_epoch: 1,
            target_hash: &target_hash,
            nonce_domain_hash: &plan.nonce_domain_hash,
            metadata_hash: &plan.metadata_hash,
            encrypted_sha256: &plan.encrypted_sha256,
            authorizing_container_manifest_hashes: auth_hashes,
            signed_at: NOW,
        },
    )?;
    let blob_kek_targets = json!({
        "blobId": BLOB_ATT_ID, "organizationId": doc.org_id,
        "activeBindingIds": [binding_id], "documentManifestHashes": [doc.manifest_hash],
        "linkedContainerManifestHashes": [ctr.manifest_hash],
        "linkedContainerKeyEpochIds": [ctr.kek_epoch_id],
        "targets": targets.iter().map(BlobContentKeyTargetRef::to_json).collect::<Vec<_>>(),
        "blobKeyTargetHash": target_hash, "blobAccessManifestHash": blob_mh,
    });
    Ok(BuiltAttachment {
        list_json: json!({ "attachments": [{
            "bindingId": binding_id, "blobId": BLOB_ATT_ID, "slotId": slot_id,
            "previousBindingId": Value::Null, "documentManifestHash": doc.manifest_hash,
            "bindingEvent": {
                "event": bind_ev.event_json, "body": bind_ev.body_json, "eventHash": bind_ev.event_hash,
            },
            "writeHeader": hdr.header_json,
            "blobKekTargets": blob_kek_targets, "writeAuthorization": blob_kek_targets,
            "contentKeyBundle": { "contentKeyEpoch": 1, "targetHash": target_hash, "targets": wrapped },
        }] }),
        download_meta: json!({
            "blobId": BLOB_ATT_ID, "byteLength": plan.encrypted_byte_length,
            "sha256": plan.encrypted_sha256, "source": { "kind": "api" },
        }),
        encrypted_bytes,
    })
}

/// Breaks the signature of every folder and document in `damaged`.
pub(crate) fn damage_bundles(answer: &mut Value, damaged: &std::sync::Mutex<Vec<String>>) {
    let Ok(damaged) = damaged.lock() else {
        return;
    };
    let bundles = answer.get_mut("bundles").and_then(Value::as_object_mut);
    for (_, bundle) in bundles.into_iter().flatten() {
        let id = bundle.pointer("/manifest/objectId").and_then(Value::as_str);
        if !damaged.iter().any(|it| id == Some(it.as_str())) {
            continue;
        }
        if let Some(Value::String(signature)) = bundle.pointer_mut("/event/event/signature") {
            let first = if signature.starts_with('A') { "B" } else { "A" };
            signature.replace_range(..1, first);
        }
    }
}

pub(crate) fn empty_policy_evidence() -> Value {
    json!({
        ORG_PERSONAL: { "policyStates": [], "organizationPayloads": [] },
        ORG_TEAM: { "policyStates": [], "organizationPayloads": [] },
    })
}

/// Corrupts the first encrypted byte of `BLOB_ATT_ID` when it is in `damaged`.
pub(crate) fn maybe_damage_blob_bytes(
    raw: &[u8],
    damaged: &std::sync::Mutex<Vec<String>>,
) -> Vec<u8> {
    let mut bytes = raw.to_vec();
    if damaged
        .lock()
        .is_ok_and(|ids| ids.iter().any(|id| id == BLOB_ATT_ID))
        && let Some(first) = bytes.first_mut()
    {
        *first ^= 0xFF;
    }
    bytes
}

pub(crate) fn mock_parent_lane_item(
    id: &str,
    org_id: &str,
    parent_id: Option<&str>,
    meta_doc_id: &str,
) -> Value {
    json!({
        "id": id, "organizationId": org_id, "parentId": parent_id,
        "systemSlot": Value::Null, "metadataDocumentId": meta_doc_id,
        "effectiveAccessLevel": "admin", "restorationId": Value::Null,
        "createdAt": NOW, "updatedAt": NOW,
    })
}

pub(crate) fn mock_lane_page_result(lane_id: &str, items: &[Value], with_watermark: bool) -> Value {
    let next_watermark = if with_watermark {
        items
            .last()
            .and_then(|item| item.get("id").and_then(Value::as_str))
            .map_or(Value::Null, |id| json!({ "id": id, "updatedAt": NOW }))
    } else {
        Value::Null
    };
    json!({
        "laneId": lane_id,
        "page": {
            "items": items, "tombstones": [], "hasMore": false,
            "nextWatermark": next_watermark,
        }
    })
}

pub(crate) fn handle_parent_lanes(
    body: &Value,
    ds: &crate::online_sync_mock_docs::MockSyncDataset,
) -> Value {
    let lanes = body
        .get("lanes")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let results: Vec<Value> = lanes
        .iter()
        .map(|lane| {
            let lane_id = lane.get("laneId").and_then(Value::as_str).unwrap_or("");
            let parent_id = lane.get("parentId").and_then(Value::as_str);
            let ids_only = lane
                .get("idsOnly")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if ids_only {
                let items: Vec<Value> = ds
                    .containers
                    .values()
                    .filter(|c| c.parent_id.as_deref() == parent_id)
                    .map(|c| {
                        json!({
                            "id": c.id, "organizationId": c.org_id, "parentId": c.parent_id,
                            "systemSlot": Value::Null, "effectiveAccessLevel": "admin",
                        })
                    })
                    .collect();
                return json!({
                    "laneId": lane_id,
                    "idsPage": {
                        "items": items, "hasMore": false, "nextWatermark": Value::Null,
                    }
                });
            }
            let items: Vec<Value> = ds
                .containers
                .values()
                .filter(|c| c.parent_id.as_deref() == parent_id)
                .map(|c| {
                    mock_parent_lane_item(&c.id, &c.org_id, c.parent_id.as_deref(), &c.meta_doc_id)
                })
                .collect();
            mock_lane_page_result(lane_id, &items, true)
        })
        .collect();
    json!({ "results": results })
}

/// Serves a malformed organization policy when `org_id` is in `damaged`, or `404`.
pub(crate) fn handle_org_policy(
    org_id: &str,
    damaged: &std::sync::Mutex<Vec<String>>,
) -> (u16, Value) {
    if damaged
        .lock()
        .is_ok_and(|ids| ids.iter().any(|id| id == org_id))
    {
        (
            200,
            json!({
                "currentState": {
                    "principalType": "organization",
                    "principalId": org_id,
                    "version": 1,
                }
            }),
        )
    } else {
        (404, json!({ "error": "not found" }))
    }
}

pub(crate) fn handle_doc_lanes(
    body: &Value,
    ds: &crate::online_sync_mock_docs::MockSyncDataset,
) -> Value {
    let lanes = body
        .get("lanes")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let results: Vec<Value> = lanes
        .iter()
        .map(|lane| {
            let lane_id = lane.get("laneId").and_then(Value::as_str).unwrap_or("");
            let cid = lane
                .get("containerId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let items: Vec<Value> = ds
                .docs
                .values()
                .filter(|d| d.container_id == cid)
                .map(|d| {
                    json!({
                        "id": d.id,
                        "currentAccessEpoch": 1,
                        "currentAccessStateHash": d.manifest_hash,
                        "effectiveAccessLevel": "admin",
                        "linkedContainerIds": [d.container_id],
                        "updateCount": 1,
                        "createdAt": NOW,
                        "updatedAt": NOW,
                    })
                })
                .collect();
            mock_lane_page_result(lane_id, &items, true)
        })
        .collect();
    json!({ "results": results })
}
