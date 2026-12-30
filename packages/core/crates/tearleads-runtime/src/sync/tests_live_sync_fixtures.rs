//! Cryptographically valid container/document writer-projection, credentials,
//! and signed update builders shared by [`super::tests_live_sync`].

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::HashMap;

use serde_json::{Value, json};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::WriterKeyMap;
use tearleads_engine::sync::crypto_dek::derive_document_content_key_commitment;
use tearleads_engine::sync::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, ContainerMutationAuthor, UserEncryptionTarget,
    derive_document_link_set_manifest_from_state, sign_access_event,
    verify_document_writer_projection,
};
use tearleads_engine::sync::projections_wire::{
    DecodedDocumentProjectionItem, HeldProjectionCitations,
    decode_document_writer_projections_batch, to_served_access_manifest_bundle,
};
use tearleads_proto::engine::v1::{
    SyncAuthorCredentials, SyncCallerUnwrapKeys, SyncInstallCredentialsRequest,
    SyncUserEncryptionTarget,
};
use zeroize::Zeroizing;

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::ORG_ID;
use crate::test_host::NativeCallbackHost;
pub(crate) use crate::test_host::{
    call_state_ok_result as call_ok, call_state_raw as call_cmd,
    deliver_json_result as deliver_http_json,
};

/// Adds the key that `author` signs with to the trusted ones.
pub(crate) fn trust_author(signers: &mut WriterKeyMap, author: &ContainerMutationAuthor) {
    let fingerprint = author.signer_key_fingerprint();
    signers.insert(
        WriterKeyIdentity::new(
            &author.signer_user_id,
            &author.signer_device_id,
            &fingerprint,
        ),
        author.signer_public_key.clone(),
    );
}

#[derive(Clone)]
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

    pub(crate) fn credentials_proto(
        &self,
        runtime_peer_seed: &str,
    ) -> SyncInstallCredentialsRequest {
        let mut user_sks = HashMap::new();
        let _ = user_sks.insert(self.target.key_fingerprint.clone(), self.kem_sk.to_vec());
        let mut req = SyncInstallCredentialsRequest::default();
        req.author = Some(SyncAuthorCredentials {
            organization_id: self.author.organization_id.clone(),
            signer_user_id: self.author.signer_user_id.clone(),
            signer_device_id: Some(self.author.signer_device_id.clone()),
            use_enrolled_device_signer: false,
            signer_public_key: Some(self.author.signer_public_key.clone()),
            signer_secret_key: Some(self.author.signer_secret_key.to_vec()),
            use_open_root_identity: false,
            root_signing_key_fingerprint: None,
        });
        req.caller_keys = Some(SyncCallerUnwrapKeys {
            user_secret_keys_by_fingerprint: user_sks,
            group_secret_keys_by_epoch_id: HashMap::new(),
            use_open_root_identity: false,
            root_signing_key_fingerprint: None,
        });
        req.user_targets = vec![SyncUserEncryptionTarget {
            user_id: self.target.user_id.clone(),
            user_device_state_hash: self.target.user_device_state_hash.clone(),
            user_key_epoch: self.target.user_key_epoch,
            public_key: self.target.public_key.clone(),
            key_fingerprint: self.target.key_fingerprint.clone(),
        }];
        req.runtime_peer_seed = runtime_peer_seed.to_owned();
        req
    }
}

pub(crate) struct DocProjectionFixture {
    pub(crate) projection: Value,
    pub(crate) document_dek: [u8; 32],
    pub(crate) doc_manifest_hash: String,
    pub(crate) ctr_manifest_hash: String,
    /// The signed manifests that let somebody write in it, sorted.
    pub(crate) authorizing_hashes: Vec<String>,
    pub(crate) target_hash: String,
}

pub(crate) struct ContainerFixture {
    pub(crate) manifest_hash: String,
    pub(crate) key_epoch_id: String,
    pub(crate) key_pk_b64: String,
    pub(crate) bundle: Value,
    /// The signed manifests of the folders above this one, root first.
    pub(crate) above: Vec<Value>,
    pub(crate) proj_wire: Value,
    /// The keys that signed this container and those above it.
    pub(crate) signers: WriterKeyMap,
}

impl ContainerFixture {
    /// The signed manifests from the root down to this container.
    pub(crate) fn path_hashes(&self) -> Vec<String> {
        serde_json::from_value(self.proj_wire["path"].clone()).unwrap()
    }
}

pub(crate) use crate::documents::tests_child_projection_fixtures::build_container_fixture;

fn verify_doc_projection_fixture(
    document_id: &str,
    ctr: &ContainerFixture,
    actor: &LiveActor,
    projection: &Value,
) {
    let batch = decode_document_writer_projections_batch(
        projection,
        &[document_id.to_owned()],
        &HeldProjectionCitations::default(),
    )
    .expect("fixture batch decode must succeed");
    let DecodedDocumentProjectionItem::Projection {
        projection: decoded_proj,
        ..
    } = &batch.results[0]
    else {
        panic!("unexpected fixture batch item: {:?}", batch.results[0]);
    };
    let mut signers = ctr.signers.clone();
    trust_author(&mut signers, &actor.author);
    verify_document_writer_projection(
        decoded_proj,
        &signers,
        &tearleads_core::canonical::StringMap::new(),
    )
    .expect("fixture verify_document_writer_projection must succeed");
}

struct DocProjectionParts {
    org_id: String,
    document_id: String,
    commitment: String,
    target_hash: String,
    doc_manifest_hash: String,
    doc_bundle: Value,
    signed_bundle: Value,
    bundle_hash: String,
    dek_target_ref: Value,
    dek_wrap_json: Value,
}

fn assemble_doc_projection_json(
    ctr: &ContainerFixture,
    parent: Option<&ContainerFixture>,
    doc: &DocProjectionParts,
) -> Value {
    let mut bundles_map = serde_json::Map::new();
    let mut path_hashes = parent.map_or_else(Vec::new, ContainerFixture::path_hashes);
    for bundle in parent
        .iter()
        .flat_map(|p| p.above.iter().chain([&p.bundle]))
    {
        bundles_map.insert(
            bundle["manifestHash"].as_str().unwrap().to_owned(),
            to_served_access_manifest_bundle(bundle).unwrap(),
        );
    }
    bundles_map.insert(
        ctr.manifest_hash.clone(),
        to_served_access_manifest_bundle(&ctr.bundle).unwrap(),
    );
    path_hashes.push(ctr.manifest_hash.clone());
    bundles_map.insert(
        doc.doc_manifest_hash.clone(),
        to_served_access_manifest_bundle(&doc.doc_bundle).unwrap(),
    );
    let mut policy_by_org = serde_json::Map::new();
    policy_by_org.insert(doc.org_id.clone(), json!({ "organizationPayloads": [] }));
    json!({
        "bundles": bundles_map, "omittedBundles": [], "policyEvidenceByOrganization": policy_by_org,
        "results": [{
            "documentId": doc.document_id,
            "projection": {
                "documentId": doc.document_id, "organizationId": doc.org_id,
                "documentManifest": doc.doc_manifest_hash,
                "documentManifestHistory": [], "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": [path_hashes],
                "authorizingContainerPaths": [ctr.proj_wire],
                "linkedContainerPublicPaths": [],
                "documentKekTargets": {
                    "documentId": doc.document_id, "linkSetManifestHash": doc.doc_manifest_hash,
                    "documentKeyTargetHash": doc.target_hash,
                    "linkedContainerManifestHashes": [ctr.manifest_hash],
                    "linkedContainerKeyEpochIds": [ctr.key_epoch_id],
                    "targets": [doc.dek_target_ref],
                },
                "contentKeyBundle": {
                    "documentId": doc.document_id, "contentKeyEpoch": 1,
                    "contentKeyCommitment": doc.commitment, "linkSetManifestHash": doc.doc_manifest_hash,
                    "targetHash": doc.target_hash, "signedBundle": doc.signed_bundle,
                    "bundleHash": doc.bundle_hash,
                    "predecessorBridge": Value::Null, "sealedKeyring": Value::Null,
                    "targets": [doc.dek_wrap_json],
                },
            },
        }],
    })
}

pub(crate) fn build_doc_projection_fixture(
    host: &NativeCallbackHost,
    org_id: &str,
    container_id: &str,
    document_id: &str,
    actor: &LiveActor,
) -> DocProjectionFixture {
    let mut rng = HostRng::new(host);
    let ctr = build_container_fixture(&mut rng, org_id, container_id, actor);
    build_doc_projection_for_container(
        &mut rng,
        org_id,
        container_id,
        &ctr,
        None,
        document_id,
        actor,
    )
}

pub(crate) fn build_doc_projection_for_container(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    org_id: &str,
    container_id: &str,
    ctr: &ContainerFixture,
    parent: Option<&ContainerFixture>,
    document_id: &str,
    actor: &LiveActor,
) -> DocProjectionFixture {
    let document_dek = [0x9A_u8; 32];
    let commitment = derive_document_content_key_commitment(document_id, 1, &document_dek).unwrap();
    let dek_wrap = wrap_document_dek_for_container(
        rng,
        &DocumentDekWrapTarget {
            document_id,
            content_key_epoch: 1,
            container_id,
            container_manifest_hash: &ctr.manifest_hash,
            container_key_epoch_id: &ctr.key_epoch_id,
            container_key_epoch: 1,
            container_public_key_b64: &ctr.key_pk_b64,
        },
        &document_dek,
    )
    .unwrap();
    let target_hash =
        compute_document_content_key_target_hash(&json!([dek_wrap.target_ref_json()])).unwrap();
    let doc_body = json!({
        "blobRewraps": [], "eventType": "document.link",
        "containerId": container_id, "containerManifestHash": ctr.manifest_hash,
    });
    let mut deps = parent.map_or_else(Vec::new, ContainerFixture::path_hashes);
    deps.push(ctr.manifest_hash.clone());
    deps.sort();
    let doc_signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: org_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &deps,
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
        rng,
        &json!({
            "version": 1, "documentId": document_id, "organizationId": org_id,
            "linkSetManifestHash": doc_derived.manifest_hash,
            "openingContainerManifestHashes": [ctr.manifest_hash],
            "authorizingManifestHashes": deps,
            "contentKeyEpoch": 1, "contentKeyCommitment": commitment,
            "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
            "signerUserId": actor.author.signer_user_id,
            "signerDeviceId": actor.author.signer_device_id,
            "signerKeyFingerprint": actor.signer_fp, "signedAt": "2026-04-07T00:00:00.000Z",
        }),
        &actor.author.signer_secret_key,
    )
    .unwrap();
    let parts = DocProjectionParts {
        org_id: org_id.to_owned(),
        document_id: document_id.to_owned(),
        commitment,
        target_hash: target_hash.clone(),
        doc_manifest_hash: doc_derived.manifest_hash.clone(),
        doc_bundle: json!({
            "event": { "body": doc_body, "event": doc_signed.event, "eventHash": doc_signed.event_hash },
            "manifest": doc_derived.manifest, "manifestHash": doc_derived.manifest_hash,
            "state": doc_derived.state,
        }),
        signed_bundle: signed_bundle.signed_bundle,
        bundle_hash: signed_bundle.bundle_hash,
        dek_target_ref: dek_wrap.target_ref_json(),
        dek_wrap_json: dek_wrap.to_json(),
    };
    let projection = assemble_doc_projection_json(ctr, parent, &parts);
    verify_doc_projection_fixture(document_id, ctr, actor, &projection);
    DocProjectionFixture {
        projection,
        document_dek,
        doc_manifest_hash: doc_derived.manifest_hash,
        ctr_manifest_hash: ctr.manifest_hash.clone(),
        authorizing_hashes: deps,
        target_hash,
    }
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

/// Makes this device know that `user_id` founded `org_id`, as reading its policy does.
/// A root folder by anyone else is refused, and by nobody known has to wait.
pub(crate) fn know_founder(host: &NativeCallbackHost, org_id: &str, user_id: &str) {
    let bundle = PrincipalPolicyBundle {
        principal_type: "organization".to_owned(),
        principal_id: org_id.to_owned(),
        state_hash: format!("state-{org_id}"),
        is_current: true,
        identity_bundle_format: 1,
        current_state_json: json!({ "version": 1, "signerUserId": user_id }).to_string(),
        current_payload_json: "{}".to_owned(),
        current_projection_json: "{}".to_owned(),
        current_grants_json: "[]".to_owned(),
        current_member_envelopes_json: "[]".to_owned(),
        previous_states_json: "[]".to_owned(),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
    };
    let mut storage = HostStoragePort::new(host);
    let saved = save_current_principal_policy_bundle(&mut storage, &bundle, 1, None, None, &[]);
    assert!(saved.unwrap());
}

/// `foreign` founded the organization, so that only who made a folder or a note is
/// wrong about what it signs.
pub(crate) fn install_credentials_with_foreign_signer(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    actor: &LiveActor,
    foreign: &LiveActor,
    runtime_seed: &str,
) {
    let mut creds = actor.credentials_json(runtime_seed);
    creds["signerPublicKeys"] = json!([{
        "userId": foreign.author.signer_user_id,
        "deviceId": foreign.author.signer_device_id,
        "keyFingerprint": foreign.signer_fp,
        "publicKeyBase64": encode_canonical_base64(&foreign.author.signer_public_key),
    }]);
    let _ = call_ok(host, state, "syncInstallCredentials", &creds);
    know_founder(host, ORG_ID, &foreign.author.signer_user_id);
}

pub(crate) fn send_known_containers_ack(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    send_text: &str,
) -> Value {
    let decl: Value = serde_json::from_str(send_text).unwrap();
    let ack = json!({
        "type": "known_containers_ack",
        "declarationId": decl["declarationId"],
        "containerIds": decl["containerIds"],
    });
    call_ok(
        host,
        state,
        "syncOnWsFrame",
        &json!({ "text": serde_json::to_string(&ack).unwrap() }),
    )
}

pub(crate) fn acknowledge_ws(host: &NativeCallbackHost, state: &mut WasmEngineState) -> Value {
    let find_ws = |v: &Value| {
        v["effects"].as_array().unwrap().iter().find_map(|e| {
            (e["type"] == "sendWebSocket")
                .then(|| e["text"].as_str().map(str::to_owned))
                .flatten()
        })
    };
    let _ = call_ok(host, state, "syncRequestCrawl", &json!({}));
    let mut step = call_ok(host, state, "syncStep", &json!({}));
    let ticket_req = step["effects"].as_array().unwrap().iter().find_map(|e| {
        let is_ticket = e["type"] == "sendHttp"
            && e["url"]
                .as_str()
                .is_some_and(|u| u.contains("/auth/ws-ticket"));
        is_ticket.then(|| e["requestId"].as_u64()).flatten()
    });
    if let Some(req_id) = ticket_req {
        step = deliver_http_json(host, state, req_id, 200, &json!({ "ticket": "ws-t1" }));
    }
    let open = call_ok(host, state, "syncOnWsOpen", &json!({}));
    let send_text = if let Some(t) = find_ws(&open) {
        t
    } else {
        let crawl_id = open["pendingHttpRequestId"]
            .as_u64()
            .or_else(|| step["pendingHttpRequestId"].as_u64())
            .unwrap_or_else(|| panic!("no crawl http: open={open} step={step}"));
        let done = deliver_http_json(
            host,
            state,
            crawl_id,
            200,
            &json!({ "results": [{
                "laneId": "root",
                "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null },
            }] }),
        );
        find_ws(&done).unwrap_or_else(|| panic!("no sendWebSocket: done={done} open={open}"))
    };
    send_known_containers_ack(host, state, &send_text)
}
