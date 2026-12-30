#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Server-shaped route matrix tests covering auth, policy, container, document,
//! and attachment [`TransparencyRouteKind`] extractors against API wire shapes.

use std::sync::Arc;

use serde_json::{Value, json};
use tearleads_client::ports::HttpMethod;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::transparency::{
    AttachmentBindingEventLeaf, DocumentContentKeyBundleLeaf, PurgeProofLeaf,
    TransparencyAttachmentEventType, TransparencyLeaf, TransparencyManifestObjectKind,
    TransparencyTrustManifest, UserDeviceStateHeadLeaf, compute_attachment_slot_id_hash,
};

use super::transparency_enforce_tests::{EngineLogFixture, GLOBAL_LOG, make_manifest};
use super::transparency_wire_routes_tests::{
    h, make_manifest_leaf, make_policy_leaf, make_signed_access_event, make_signed_dek_bundle,
    proof_json, verify_single_response,
};
use super::transparency_wire_tests::build_user_identity_payload;
use crate::transparency::WireVerifyStep;

struct AllRoutesFixture {
    manifest: Arc<TransparencyTrustManifest>,
    id_resp: Value,
    dev_user_id: String,
    dev_state: Value,
    dev_sh: String,
    org_sh: String,
    ctr_mh: String,
    doc_mh: String,
    slot_mh: String,
    dek_sb: Value,
    del_ev: Value,
    bind_ev: Value,
    bind_ev_hash: String,
    det_ev: Value,
    all_proof: Value,
}

pub(super) fn make_signed_device_state(user_id: &str) -> (Value, String) {
    let state = json!({
        "suite": "tearleads.user-device-state.ml-dsa87-ml-kem1024.v1",
        "userId": user_id,
        "version": 1,
        "prevStateHash": Value::Null,
        "keyEpoch": 1,
        "rootSigningKeyFingerprint": h("root-sign-fp"),
        "rootRecoveryKeyFingerprint": h("root-rec-fp"),
        "userEncryptionKeyFingerprint": h("uek-1"),
        "devices": [{
            "deviceId": "11111111-1111-4111-8111-111111111111",
            "signingKeyFingerprint": h("dev-sign-fp"),
            "encapsulationKeyFingerprint": h("dev-enc-fp"),
            "addedAt": "2026-12-29T12:00:00.000Z",
            "encryptedLabel": Value::Null,
            "encryptedDescriptor": Value::Null,
        }],
        "keyEnvelopesHash": h("env-hash"),
        "sealedUserKeyringHash": Value::Null,
        "signedAt": "2026-12-29T12:00:00.000Z",
        "signerKind": "root",
        "signerDeviceId": Value::Null,
        "signerKeyFingerprint": h("root-sign-fp"),
        "signature": "AAAA",
    });
    let art = crate::sync::artifact_from_json(&state).unwrap();
    let digest = tearleads_core::keying::read_artifact(Some(&art), "userDeviceState", |val| {
        let (normalized, _) =
            tearleads_core::keying::device::state::UserDeviceState::normalize_signed(val)?;
        normalized.hash()
    })
    .unwrap()
    .unwrap();
    (state, crate::sync::hex_lower(&digest))
}

fn append_core_leaves(
    fx: &mut EngineLogFixture,
    pop_leaf: &TransparencyLeaf,
    (dev_uid, dev_sh, org_sh, ctr_mh, doc_mh): (&str, &str, &str, &str, &str),
    (dek_bh, del_ev_hash): (String, String),
) -> Vec<usize> {
    vec![
        fx.append(pop_leaf),
        fx.append(&TransparencyLeaf::UserDeviceStateHead(
            UserDeviceStateHeadLeaf {
                user_id: dev_uid.to_owned(),
                device_state_version: 1,
                prev_hash: None,
                state_hash: dev_sh.to_owned(),
                key_epoch: 1,
                user_encryption_key_fingerprint: h("uek-1"),
            },
        )),
        fx.append(&make_policy_leaf(
            "org-1",
            ManagedPrincipalKind::Organization,
            "org-1",
            1,
            None,
            org_sh,
        )),
        fx.append(&make_manifest_leaf(
            TransparencyManifestObjectKind::Container,
            "ctr-1",
            "org-1",
            1,
            None,
            ctr_mh,
        )),
        fx.append(&make_manifest_leaf(
            TransparencyManifestObjectKind::Document,
            "doc-1",
            "org-1",
            1,
            None,
            doc_mh,
        )),
        fx.append(&TransparencyLeaf::DocumentContentKeyBundle(
            DocumentContentKeyBundleLeaf {
                document_id: "doc-1".to_owned(),
                organization_id: "org-1".to_owned(),
                content_key_epoch: 1,
                prev_hash: None,
                bundle_hash: dek_bh,
                link_set_manifest_hash: doc_mh.to_owned(),
                content_key_commitment: h("comm-1"),
            },
        )),
        fx.append(&TransparencyLeaf::PurgeProof(PurgeProofLeaf {
            object_kind: TransparencyManifestObjectKind::Container,
            object_id: "ctr-1".to_owned(),
            organization_id: "org-1".to_owned(),
            prev_hash: ctr_mh.to_owned(),
            event_hash: del_ev_hash,
            source_container_id: None,
        })),
        fx.append(&TransparencyLeaf::PurgeProof(PurgeProofLeaf {
            object_kind: TransparencyManifestObjectKind::Document,
            object_id: "doc-1".to_owned(),
            organization_id: "org-1".to_owned(),
            prev_hash: doc_mh.to_owned(),
            event_hash: h("doc-purge-ev"),
            source_container_id: None,
        })),
    ]
}

fn append_attachment_leaves(
    fx: &mut EngineLogFixture,
    slot_mh: &str,
    bind_ev_hash: &str,
    detach_ev_hash: String,
) -> [usize; 2] {
    let slot_hash = compute_attachment_slot_id_hash("org-1", "doc-1", "slot-1").unwrap();
    let i_bind = fx.append(&TransparencyLeaf::AttachmentBindingEvent(
        AttachmentBindingEventLeaf {
            organization_id: "org-1".to_owned(),
            document_id: "doc-1".to_owned(),
            slot_id_hash: slot_hash.clone(),
            blob_id: "blob-1".to_owned(),
            binding_id: "bind-1".to_owned(),
            previous_binding_id: None,
            event_type: TransparencyAttachmentEventType::Bind,
            prev_hash: None,
            event_hash: bind_ev_hash.to_owned(),
            document_manifest_hash: slot_mh.to_owned(),
        },
    ));
    let i_det = fx.append(&TransparencyLeaf::AttachmentBindingEvent(
        AttachmentBindingEventLeaf {
            organization_id: "org-1".to_owned(),
            document_id: "doc-1".to_owned(),
            slot_id_hash: slot_hash,
            blob_id: "blob-1".to_owned(),
            binding_id: "bind-1".to_owned(),
            previous_binding_id: None,
            event_type: TransparencyAttachmentEventType::Detach,
            prev_hash: Some(bind_ev_hash.to_owned()),
            event_hash: detach_ev_hash,
            document_manifest_hash: slot_mh.to_owned(),
        },
    ));
    [i_bind, i_det]
}

fn build_all_routes_fixture() -> AllRoutesFixture {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x51; 32], "wit-1", [0x52; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let (id_resp, pop_leaf) = build_user_identity_payload("alice", [0x53; 32]);
    let dev_user_id = "22222222-2222-4222-8222-222222222222".to_owned();
    let (dev_state, dev_sh) = make_signed_device_state(&dev_user_id);
    let org_sh = h("org-sh-1");
    let (ctr_mh, doc_mh, slot_mh) = (h("ctr-mh-1"), h("doc-mh-1"), h("slot-mh-1"));
    let (dek_sb, dek_bh) = make_signed_dek_bundle("doc-1", "org-1", 1, &doc_mh, &h("comm-1"));
    let (del_ev, del_ev_hash) = make_signed_access_event(
        "container.delete",
        "container",
        "ctr-1",
        "org-1",
        Some(&ctr_mh),
    );
    let (bind_ev, bind_ev_hash) =
        make_signed_access_event("attachment.bind", "blob", "blob-1", "org-1", None);
    let (detach_ev, detach_ev_hash) =
        make_signed_access_event("attachment.detach", "blob", "blob-1", "org-1", None);
    let mut idxs = append_core_leaves(
        &mut fx,
        &pop_leaf,
        (&dev_user_id, &dev_sh, &org_sh, &ctr_mh, &doc_mh),
        (dek_bh, del_ev_hash),
    );
    idxs.extend(append_attachment_leaves(
        &mut fx,
        &slot_mh,
        &bind_ev_hash,
        detach_ev_hash,
    ));
    let all_proof = proof_json(&fx, &idxs);
    AllRoutesFixture {
        manifest,
        id_resp,
        dev_user_id,
        dev_state,
        dev_sh,
        org_sh,
        ctr_mh,
        doc_mh,
        slot_mh,
        dek_sb,
        del_ev,
        bind_ev,
        bind_ev_hash,
        det_ev: detach_ev,
        all_proof,
    }
}

fn assert_all_complete(
    manifest: &Arc<TransparencyTrustManifest>,
    cases: Vec<(HttpMethod, &str, Option<Value>, Value)>,
) {
    for (method, path, req_body, resp_body) in cases {
        let res = verify_single_response(manifest, method, path, req_body.as_ref(), &resp_body);
        assert!(
            matches!(res, Ok(WireVerifyStep::Complete { .. })),
            "route {method:?} {path} failed: {res:?}"
        );
    }
}

#[test]
fn server_shaped_extractors_cover_auth_and_policy_routes() {
    let f = build_all_routes_fixture();
    let org_head = json!({
        "principalType": "organization", "principalId": "org-1",
        "version": 1, "stateHash": f.org_sh, "keyEpoch": 1, "keyFingerprint": h("pk-fp"),
    });
    let dev_path = format!("/auth/device-states/{}", f.dev_user_id);
    assert_all_complete(
        &f.manifest,
        vec![
            (
                HttpMethod::Get,
                "/auth/user-identity/alice",
                None,
                json!({ "rootIdentityPop": f.id_resp["rootIdentityPop"], "transparencyProof": f.all_proof }),
            ),
            (
                HttpMethod::Get,
                &dev_path,
                None,
                json!({
                    "head": { "userId": f.dev_user_id, "version": 1, "stateHash": f.dev_sh },
                    "links": [{ "state": f.dev_state }],
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Get,
                &dev_path,
                None,
                json!({
                    "head": { "userId": f.dev_user_id, "version": 1, "stateHash": f.dev_sh },
                    "links": [],
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Put,
                "/auth/device-state",
                Some(json!({ "link": { "state": f.dev_state } })),
                json!({ "head": { "userId": f.dev_user_id, "stateHash": f.dev_sh }, "transparencyProof": f.all_proof }),
            ),
            (
                HttpMethod::Get,
                "/auth/device-state/keys",
                None,
                json!({
                    "head": { "userId": f.dev_user_id, "version": 1, "stateHash": f.dev_sh },
                    "sealedUserKeyring": { "keyEpoch": 1, "userEncryptionKeyFingerprint": h("uek-1") },
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Get,
                "/principals/organization/org-1/policy",
                None,
                json!({ "unchanged": true, "head": org_head, "transparencyProof": f.all_proof }),
            ),
            (
                HttpMethod::Get,
                "/principals/history",
                None,
                json!({ "currentState": org_head, "previousStates": [], "transparencyProof": f.all_proof }),
            ),
            (
                HttpMethod::Get,
                "/principals/organization/org-1/policy/member-envelopes",
                None,
                json!({ "stateHash": f.org_sh, "transparencyProof": f.all_proof }),
            ),
            (
                HttpMethod::Post,
                "/organizations/org-1/groups",
                None,
                json!({
                    "organizationPolicy": { "head": org_head, "containerMutations": [] },
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Delete,
                "/organizations/org-1/groups/grp-1",
                None,
                json!({
                    "organizationId": "org-1",
                    "organizationPolicy": { "head": org_head, "containerMutations": [] },
                    "transparencyProof": f.all_proof,
                }),
            ),
        ],
    );
}

#[test]
fn server_shaped_extractors_cover_container_and_document_sync_routes() {
    let f = build_all_routes_fixture();
    let org_head = json!({
        "principalType": "organization", "principalId": "org-1",
        "version": 1, "stateHash": f.org_sh, "keyEpoch": 1, "keyFingerprint": h("pk-fp"),
    });
    let doc_manifest = json!({
        "manifestHash": f.doc_mh,
        "state": {
            "documentId": "doc-1", "organizationId": "org-1",
            "epoch": 1, "previousManifestHash": Value::Null,
        },
    });
    assert_all_complete(
        &f.manifest,
        vec![
            (
                HttpMethod::Post,
                "/containers/with-metadata-document",
                Some(
                    json!({ "metadataDocument": { "contentKeyBundle": { "signedBundle": f.dek_sb } } }),
                ),
                json!({
                    "container": { "containerId": "ctr-1", "organizationId": "org-1",
                                   "manifestHead": { "epoch": 1, "manifestHash": f.ctr_mh } },
                    "metadataDocument": { "id": "doc-1", "manifestHash": f.doc_mh },
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Post,
                "/containers/ctr-1/delete",
                Some(json!({ "event": f.del_ev })),
                json!({ "containerId": "ctr-1", "transparencyProof": f.all_proof }),
            ),
            (
                HttpMethod::Get,
                "/containers/ctr-1/kek-log",
                None,
                json!({
                    "epochs": [{ "containerId": "ctr-1", "accessManifestHash": f.ctr_mh }],
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Post,
                "/documents",
                Some(json!({ "contentKeyBundle": { "signedBundle": f.dek_sb } })),
                json!({ "id": "doc-1", "manifestHash": f.doc_mh, "transparencyProof": f.all_proof }),
            ),
            (
                HttpMethod::Post,
                "/documents/doc-1/link",
                Some(json!({ "event": { "organizationId": "org-1" } })),
                json!({ "id": "doc-1", "manifestHash": f.doc_mh, "transparencyProof": f.all_proof }),
            ),
            (
                HttpMethod::Post,
                "/documents/doc-1/sync",
                None,
                json!({ "contentKeyBundles": [{ "signedBundle": f.dek_sb }], "transparencyProof": f.all_proof }),
            ),
            (
                HttpMethod::Post,
                "/documents/pulls/query",
                None,
                json!({
                    "results": [{ "documentId": "doc-1", "sync": { "contentKeyBundles": [{ "signedBundle": f.dek_sb }] } }],
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Post,
                "/documents/writer-projections/query",
                None,
                json!({
                    "bundles": { f.doc_mh.clone(): doc_manifest },
                    "policyEvidenceByOrganization": { "org-1": { "organization": { "head": org_head } } },
                    "results": [{ "documentId": "doc-1", "projection": { "contentKeyBundle": { "signedBundle": f.dek_sb } } }],
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Get,
                "/documents/doc-1/dek-log",
                None,
                json!({ "epochs": [{ "signedBundle": f.dek_sb }], "transparencyProof": f.all_proof }),
            ),
        ],
    );
}

#[test]
fn server_shaped_extractors_cover_purge_and_attachment_routes() {
    let f = build_all_routes_fixture();
    let doc_manifest = json!({
        "manifestHash": f.doc_mh,
        "state": {
            "documentId": "doc-1", "organizationId": "org-1",
            "epoch": 1, "previousManifestHash": Value::Null,
        },
    });
    assert_all_complete(
        &f.manifest,
        vec![
            (
                HttpMethod::Get,
                "/documents/doc-1/purge",
                None,
                json!({
                    "documentId": "doc-1", "documentManifest": doc_manifest,
                    "purgeEvent": { "eventHash": h("doc-purge-ev"), "event": { "organizationId": "org-1" } },
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Post,
                "/documents/doc-1/purge",
                None,
                json!({
                    "documentId": "doc-1", "documentManifest": doc_manifest,
                    "purgeEvent": { "eventHash": h("doc-purge-ev"), "event": { "organizationId": "org-1" } },
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Post,
                "/blobs/blob-1/attachment-bindings",
                Some(json!({ "event": f.bind_ev })),
                json!({
                    "documentId": "doc-1", "slotId": "slot-1", "blobId": "blob-1", "bindingId": "bind-1",
                    "eventHash": f.bind_ev_hash, "documentManifestHash": f.slot_mh,
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Post,
                "/blobs/blob-1/attachment-bindings/bind-1/detach",
                Some(json!({ "event": f.det_ev, "body": { "documentManifestHash": f.slot_mh } })),
                json!({
                    "documentId": "doc-1", "slotId": "slot-1", "blobId": "blob-1", "bindingId": "bind-1",
                    "transparencyProof": f.all_proof,
                }),
            ),
            (
                HttpMethod::Get,
                "/documents/doc-1/attachments/recoverable",
                None,
                json!({
                    "attachments": [{
                        "slotId": "slot-1", "blobId": "blob-1", "bindingId": "bind-1",
                        "documentManifestHash": f.slot_mh,
                        "blobKekTargets": { "organizationId": "org-1" },
                        "bindingEvent": { "eventHash": f.bind_ev_hash },
                    }],
                    "transparencyProof": f.all_proof,
                }),
            ),
        ],
    );
}
