//! Cryptographically valid container/document writer-projection, credentials,
//! and signed update builders shared by [`super::tests_live_sync`].

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::crdt::document_shape::{initialize_document_kind, set_document_text};
use tearleads_engine::crdt::{
    create_document_with_peer_id, export_updates_since, get_import_blob_metadata,
};
use tearleads_engine::sync::crypto_dek::derive_document_content_key_commitment;
use tearleads_engine::sync::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use tearleads_engine::sync::crypto_records::{
    DocumentUpdateRecordMeta, encrypt_document_loro_update,
};
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::document_write::{WriteHeaderSignInput, sign_write_header};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, ContainerMutationAuthor, UserEncryptionTarget,
    build_container_key_epoch_json, build_container_user_wrap,
    derive_container_manifest_from_state, derive_document_link_set_manifest_from_state,
    sign_access_event, verify_document_writer_projection,
};
use tearleads_engine::sync::projections_wire::{
    DecodedDocumentProjectionItem, HeldProjectionCitations,
    decode_document_writer_projections_batch, to_served_access_manifest_bundle,
};
use zeroize::Zeroizing;

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostRng;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

pub(crate) struct LiveActor {
    pub(crate) author: ContainerMutationAuthor,
    pub(crate) target: UserEncryptionTarget,
    pub(crate) kem_sk: Zeroizing<Vec<u8>>,
    pub(crate) signer_fp: String,
}

impl LiveActor {
    pub(crate) fn new(seed: u8, org_id: &str, user_id: &str, device_id: &str) -> Self {
        let (verify_key, signing_key) = ml_dsa87_keygen(&[seed; 32]).unwrap();
        let (encap_key, decap_key) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
        let signer_fp = hex_lower(&sha256_bytes(&verify_key));
        let kem_fp = hex_lower(&sha256_bytes(&encap_key));
        let state_hash = hex_lower(&sha256_bytes(format!("dev-head:{user_id}").as_bytes()));
        Self {
            author: ContainerMutationAuthor {
                organization_id: org_id.to_owned(),
                signer_user_id: user_id.to_owned(),
                signer_device_id: device_id.to_owned(),
                signer_public_key: verify_key,
                signer_secret_key: Zeroizing::new(signing_key),
            },
            target: UserEncryptionTarget {
                user_id: user_id.to_owned(),
                user_device_state_hash: state_hash,
                user_key_epoch: 1,
                public_key: encap_key,
                key_fingerprint: kem_fp,
            },
            kem_sk: Zeroizing::new(decap_key),
            signer_fp,
        }
    }

    pub(crate) fn credentials_json(&self, runtime_peer_seed: &str) -> Value {
        let mut user_sks = serde_json::Map::new();
        user_sks.insert(
            self.target.key_fingerprint.clone(),
            Value::String(encode_canonical_base64(&self.kem_sk)),
        );
        json!({
            "author": {
                "organizationId": self.author.organization_id,
                "signerUserId": self.author.signer_user_id,
                "signerDeviceId": self.author.signer_device_id,
                "signerPublicKeyBase64": encode_canonical_base64(&self.author.signer_public_key),
                "signerSecretKeyBase64": encode_canonical_base64(&self.author.signer_secret_key),
            },
            "callerKeys": {
                "userSecretKeysByFingerprint": user_sks,
            },
            "userTargets": [{
                "userId": self.target.user_id,
                "userDeviceStateHash": self.target.user_device_state_hash,
                "userKeyEpoch": self.target.user_key_epoch,
                "publicKeyBase64": encode_canonical_base64(&self.target.public_key),
                "keyFingerprint": self.target.key_fingerprint,
            }],
            "runtimePeerSeed": runtime_peer_seed,
        })
    }
}

pub(crate) struct DocProjectionFixture {
    pub(crate) projection: Value,
    pub(crate) document_dek: [u8; 32],
    pub(crate) doc_manifest_hash: String,
    pub(crate) ctr_manifest_hash: String,
    pub(crate) target_hash: String,
}

pub(crate) fn build_doc_projection_fixture(
    host: &NativeCallbackHost,
    org_id: &str,
    container_id: &str,
    document_id: &str,
    actor: &LiveActor,
) -> DocProjectionFixture {
    let mut rng = HostRng::new(host);
    let root_kek = [0x4D_u8; 32];
    let pair = derive_container_kek_wrapping_key_pair(container_id, &root_kek).unwrap();
    let key_pk_b64 = encode_canonical_base64(&pair.public_key);
    let key_epoch_id = compute_container_kek_material_id(container_id, 1, &root_kek).unwrap();
    let user_head = actor.target.referenced_user_device_head_json();
    let direct_grants = json!([{
        "subjectType": "user",
        "subjectId": actor.author.signer_user_id,
        "accessLevel": "admin",
    }]);
    let ctr_body = json!({
        "eventType": "container.create",
        "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
        "metadataDocumentId": format!("meta-{container_id}"), "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": key_pk_b64,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [user_head],
    });
    let ctr_signed = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: container_id,
            organization_id: org_id,
            event_type: "container.create",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &[],
            body: &ctr_body,
            event_id: "00000000-0000-4000-8000-000000000011",
            signed_at: "2026-04-07T00:00:00.000Z",
        },
        &actor.author,
    )
    .unwrap();
    let ctr_derived = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": container_id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": ctr_signed.event_hash,
        "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
        "metadataDocumentId": format!("meta-{container_id}"), "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": key_pk_b64,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [user_head],
    }))
    .unwrap();
    let key_epoch = build_container_key_epoch_json(
        container_id,
        &key_epoch_id,
        1,
        &ctr_derived.manifest_hash,
        &ctr_signed.event_hash,
        None,
    );
    let (wrap, _, target) = build_container_user_wrap(
        &mut rng,
        &key_epoch_id,
        &ctr_derived.manifest_hash,
        &actor.target,
        &root_kek,
    )
    .unwrap();
    let ctr_bundle = json!({
        "event": { "body": ctr_body, "event": ctr_signed.event, "eventHash": ctr_signed.event_hash },
        "manifest": ctr_derived.manifest,
        "manifestHash": ctr_derived.manifest_hash,
        "state": ctr_derived.state,
    });
    let ctr_kek = json!({
        "containerId": container_id,
        "accessManifestHash": ctr_derived.manifest_hash,
        "containerKeyEpoch": 1,
        "containerKeyEpochId": key_epoch_id,
        "containerManifestHistory": [],
        "keyEpoch": key_epoch,
        "keyEpochHash": compute_container_key_epoch_hash(&key_epoch).unwrap(),
        "keyring": Value::Null,
        "keyTargetHash": compute_container_kek_recipient_target_hash(&json!([target])).unwrap(),
        "parentContainerKeyEpochId": Value::Null,
        "recipientTargets": [target],
        "wraps": [wrap],
    });
    let ctr_proj_wire = json!({
        "containerId": container_id,
        "organizationId": org_id,
        "parentContainerId": Value::Null,
        "metadataDocumentId": format!("meta-{container_id}"),
        "path": [ctr_derived.manifest_hash],
        "containerKeks": [ctr_kek],
    });

    let document_dek = [0x9A_u8; 32];
    let commitment = derive_document_content_key_commitment(document_id, 1, &document_dek).unwrap();
    let dek_wrap = wrap_document_dek_for_container(
        &mut rng,
        &DocumentDekWrapTarget {
            document_id,
            content_key_epoch: 1,
            container_id,
            container_manifest_hash: &ctr_derived.manifest_hash,
            container_key_epoch_id: &key_epoch_id,
            container_key_epoch: 1,
            container_public_key_b64: &key_pk_b64,
        },
        &document_dek,
    )
    .unwrap();
    let target_hash =
        compute_document_content_key_target_hash(&json!([dek_wrap.target_ref_json()])).unwrap();
    let doc_body = json!({
        "blobRewraps": [],
        "eventType": "document.link",
        "containerId": container_id,
        "containerManifestHash": ctr_derived.manifest_hash,
    });
    let doc_signed = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: org_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: std::slice::from_ref(&ctr_derived.manifest_hash),
            body: &doc_body,
            event_id: "00000000-0000-4000-8000-000000000022",
            signed_at: "2026-04-07T00:00:00.000Z",
        },
        &actor.author,
    )
    .unwrap();
    let doc_derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": document_id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": doc_signed.event_hash,
        "linkedContainerIds": [container_id],
    }))
    .unwrap();
    let signed_bundle = sign_document_content_key_bundle(
        &mut rng,
        &json!({
            "version": 1, "documentId": document_id, "organizationId": org_id,
            "linkSetManifestHash": doc_derived.manifest_hash,
            "openingContainerManifestHashes": [ctr_derived.manifest_hash],
            "authorizingManifestHashes": [ctr_derived.manifest_hash],
            "contentKeyEpoch": 1, "contentKeyCommitment": commitment,
            "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
            "signerUserId": actor.author.signer_user_id,
            "signerDeviceId": actor.author.signer_device_id,
            "signerKeyFingerprint": actor.signer_fp, "signedAt": "2026-04-07T00:00:00.000Z",
        }),
        &actor.author.signer_secret_key,
    )
    .unwrap();
    let doc_bundle = json!({
        "event": { "body": doc_body, "event": doc_signed.event, "eventHash": doc_signed.event_hash },
        "manifest": doc_derived.manifest,
        "manifestHash": doc_derived.manifest_hash,
        "state": doc_derived.state,
    });
    let mut bundles_map = serde_json::Map::new();
    bundles_map.insert(
        ctr_derived.manifest_hash.clone(),
        to_served_access_manifest_bundle(&ctr_bundle).unwrap(),
    );
    bundles_map.insert(
        doc_derived.manifest_hash.clone(),
        to_served_access_manifest_bundle(&doc_bundle).unwrap(),
    );
    let mut policy_by_org = serde_json::Map::new();
    policy_by_org.insert(org_id.to_owned(), json!({ "organizationPayloads": [] }));
    let projection = json!({
        "bundles": bundles_map,
        "omittedBundles": [],
        "policyEvidenceByOrganization": policy_by_org,
        "results": [{
            "documentId": document_id,
            "projection": {
                "documentId": document_id,
                "organizationId": org_id,
                "documentManifest": doc_derived.manifest_hash,
                "documentManifestHistory": [],
                "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": [[ctr_derived.manifest_hash]],
                "authorizingContainerPaths": [ctr_proj_wire],
                "linkedContainerPublicPaths": [],
                "documentKekTargets": {
                    "documentId": document_id,
                    "linkSetManifestHash": doc_derived.manifest_hash,
                    "documentKeyTargetHash": target_hash,
                    "linkedContainerManifestHashes": [ctr_derived.manifest_hash],
                    "linkedContainerKeyEpochIds": [key_epoch_id],
                    "targets": [dek_wrap.target_ref_json()],
                },
                "contentKeyBundle": {
                    "documentId": document_id,
                    "contentKeyEpoch": 1,
                    "contentKeyCommitment": commitment,
                    "linkSetManifestHash": doc_derived.manifest_hash,
                    "targetHash": target_hash,
                    "signedBundle": signed_bundle.signed_bundle,
                    "bundleHash": signed_bundle.bundle_hash,
                    "predecessorBridge": Value::Null,
                    "sealedKeyring": Value::Null,
                    "targets": [dek_wrap.to_json()],
                },
            },
        }],
    });
    let batch = decode_document_writer_projections_batch(
        &projection,
        &[document_id.to_owned()],
        &HeldProjectionCitations::default(),
    )
    .expect("fixture batch decode must succeed");
    let DecodedDocumentProjectionItem::Projection {
        projection: decoded_proj,
        ..
    } = &batch.results[0]
    else {
        panic!("unexpected fixture batch item: {:?}", &batch.results[0]);
    };
    let mut signers = std::collections::BTreeMap::new();
    signers.insert(
        WriterKeyIdentity::new(
            &actor.author.signer_user_id,
            &actor.author.signer_device_id,
            &actor.signer_fp,
        ),
        actor.author.signer_public_key.clone(),
    );
    verify_document_writer_projection(decoded_proj, &signers, &std::collections::BTreeMap::new())
        .expect("fixture verify_document_writer_projection must succeed");
    DocProjectionFixture {
        projection,
        document_dek,
        doc_manifest_hash: doc_derived.manifest_hash,
        ctr_manifest_hash: ctr_derived.manifest_hash,
        target_hash,
    }
}

pub(crate) fn build_remote_signed_update(
    host: &NativeCallbackHost,
    org_id: &str,
    document_id: &str,
    update_id: &str,
    text: &str,
    actor: &LiveActor,
    fixture: &DocProjectionFixture,
) -> Value {
    let mut rng = HostRng::new(host);
    let doc = create_document_with_peer_id(99_991).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, text).unwrap();
    let plaintext = export_updates_since(&doc, None).unwrap();
    let vv = get_import_blob_metadata(&plaintext).unwrap();
    let env = encrypt_document_loro_update(
        &tearleads_engine::blobs::PureRustBulkCrypto,
        &mut rng,
        &fixture.document_dek,
        &DocumentUpdateRecordMeta {
            organization_id: org_id,
            document_id,
            content_key_epoch: 1,
            update_id,
            partial_start_vv: &vv.partial_start_version_vector,
            partial_end_vv: &vv.partial_end_version_vector,
            dependency_vv: &vv.dependency_version_vector,
        },
        &plaintext,
    )
    .unwrap();
    let signed = sign_write_header(
        &mut rng,
        &WriteHeaderSignInput {
            organization_id: org_id,
            object_kind: "document",
            object_id: document_id,
            access_manifest_hash: &fixture.doc_manifest_hash,
            content_key_epoch: 1,
            target_hash: &fixture.target_hash,
            content_record_id: update_id,
            nonce_domain_hash: &env.nonce_domain_hash,
            metadata_hash: &env.metadata_hash,
            ciphertext_hash: &env.ciphertext_hash,
            dependency_manifest_hashes: std::slice::from_ref(&fixture.ctr_manifest_hash),
            writer_user_id: &actor.author.signer_user_id,
            writer_device_id: &actor.author.signer_device_id,
            writer_public_key: &actor.author.signer_public_key,
            signed_at: "2026-04-07T00:00:05.000Z",
        },
        &actor.author.signer_secret_key,
    )
    .unwrap();
    json!({
        "id": update_id,
        "documentId": document_id,
        "accessEpoch": 1,
        "authorFingerprint": actor.signer_fp,
        "createdAt": "2026-04-07T00:00:05.000Z",
        "dependencyVersionVector": vv.dependency_version_vector,
        "partialStartVersionVector": vv.partial_start_version_vector,
        "partialEndVersionVector": vv.partial_end_version_vector,
        "plaintextHash": env.plaintext_hash,
        "encryptedData": env.encrypted_data,
        "writeHeader": signed.header_json,
    })
}

pub(crate) fn call_cmd(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    serde_json::from_slice(&resp).unwrap()
}

pub(crate) fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let val = call_cmd(host, state, method, params);
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val["result"].clone()
}

pub(crate) fn find_http_effect(result: &Value) -> Option<(u64, String, String, Value)> {
    let eff = result["effects"]
        .as_array()?
        .iter()
        .find(|e| e["type"] == "sendHttp")?;
    let body = eff["bodyBase64"].as_str().map_or(Value::Null, |b64| {
        let raw = decode_canonical_base64(b64).unwrap_or_default();
        serde_json::from_slice(&raw).unwrap_or(Value::Null)
    });
    Some((
        eff["requestId"].as_u64().unwrap(),
        eff["method"].as_str().unwrap().to_owned(),
        eff["url"].as_str().unwrap().to_owned(),
        body,
    ))
}

pub(crate) fn deliver_http_json(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    request_id: u64,
    status: u16,
    body: &Value,
) -> Value {
    let bytes = serde_json::to_vec(body).unwrap();
    call_ok(
        host,
        state,
        "syncDeliverHttpResponse",
        &json!({
            "requestId": request_id,
            "status": status,
            "headers": [{ "name": "content-type", "value": "application/json" }],
            "bodyBase64": encode_canonical_base64(&bytes),
        }),
    )
}
