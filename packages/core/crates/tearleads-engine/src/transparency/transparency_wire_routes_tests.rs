#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Server-shaped end-to-end wire extractor and proof verification tests
//! covering all classified [`TransparencyRouteKind`] variants against exact
//! TypeScript API validator response shapes (`#3771`).

use std::sync::Arc;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest};
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::document::document_content_key_bundle_hash;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode, read_artifact};
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, AttachmentBindingEventLeaf, DocumentContentKeyBundleLeaf,
    MAX_ENVELOPE_INCLUSIONS, PrincipalPolicyHeadLeaf, PurgeProofLeaf,
    TransparencyAttachmentEventType, TransparencyLeaf, TransparencyManifestObjectKind,
    TransparencyProofEnvelope, TransparencyTrustManifest, UserDeviceStateHeadLeaf,
    compute_attachment_slot_id_hash,
};

use super::transparency_enforce_tests::{
    EngineLogFixture, GLOBAL_LOG, envelope_to_json, make_manifest, open_db,
};
use super::transparency_wire_matrix_tests::{make_genesis_policy_state, make_signed_device_state};
use super::transparency_wire_tests::{
    API_ORIGIN, NOW_ISO, NOW_UNIX, build_user_identity_payload, json_resp,
};
use crate::sync::{SyncError, artifact_from_json};
use crate::transparency::{
    WireVerifyMeta, WireVerifyStep, prepare_transparency_request_dyn,
    start_transparency_response_verify_dyn,
};

pub(super) fn h(tag: &str) -> String {
    encode_lower_hex(&sha256_bytes(tag.as_bytes()))
}

fn meta() -> WireVerifyMeta {
    WireVerifyMeta {
        api_origin: API_ORIGIN.to_owned(),
        bearer_token: Some("tok".to_owned()),
        now_unix_seconds: NOW_UNIX,
        now_iso: NOW_ISO.to_owned(),
    }
}

pub(super) fn make_signed_access_event(
    event_type: &str,
    object_kind: &str,
    object_id: &str,
    org_id: &str,
    prev_hash: Option<&str>,
) -> (Value, String) {
    let ev = json!({
        "version": 1,
        "eventId": "ev-1",
        "eventType": event_type,
        "objectKind": object_kind,
        "objectId": object_id,
        "organizationId": org_id,
        "previousManifestHash": prev_hash,
        "bodyHash": h("body"),
        "dependencyManifestHashes": [],
        "signerUserId": "alice",
        "signerDeviceId": "dev-1",
        "signerKeyFingerprint": h("sig-fp"),
        "signedAt": NOW_ISO,
        "signature": "c2lnbmF0dXJl",
    });
    let art = artifact_from_json(&ev).unwrap();
    let digest = read_artifact(Some(&art), "event", |v| {
        access_event_hash(&AccessEvent::normalize(v)?)
    })
    .unwrap()
    .unwrap();
    (ev, encode_lower_hex(&digest))
}

pub(super) fn make_signed_dek_bundle(
    doc_id: &str,
    org_id: &str,
    epoch: u64,
    lmh: &str,
    comm: &str,
) -> (Value, String) {
    let sb = json!({
        "version": 1,
        "documentId": doc_id,
        "organizationId": org_id,
        "contentKeyEpoch": epoch,
        "contentKeyCommitment": comm,
        "linkSetManifestHash": lmh,
        "openingContainerManifestHashes": [h("open-ctr")],
        "authorizingManifestHashes": [h("auth-ctr")],
        "predecessorBridgeHash": if epoch == 1 { Value::Null } else { json!(h("bridge")) },
        "sealedKeyringHash": if epoch == 1 { Value::Null } else { json!(h("kr")) },
        "signerUserId": "alice",
        "signerDeviceId": "dev-1",
        "signerKeyFingerprint": h("sig-fp"),
        "signedAt": NOW_ISO,
        "signature": "c2lnbmF0dXJl",
    });
    let art = artifact_from_json(&sb).unwrap();
    let digest = read_artifact(Some(&art), "signedBundle", document_content_key_bundle_hash)
        .unwrap()
        .unwrap();
    (sb, encode_lower_hex(&digest))
}

pub(super) fn make_manifest_leaf(
    kind: TransparencyManifestObjectKind,
    id: &str,
    org_id: &str,
    epoch: u64,
    prev: Option<String>,
    mh: &str,
) -> TransparencyLeaf {
    TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: kind,
        object_id: id.to_owned(),
        organization_id: org_id.to_owned(),
        epoch,
        prev_hash: prev,
        manifest_hash: mh.to_owned(),
    })
}

pub(super) fn make_policy_leaf(
    org_id: &str,
    ptype: ManagedPrincipalKind,
    pid: &str,
    version: u64,
    prev: Option<String>,
    sh: &str,
) -> TransparencyLeaf {
    TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: org_id.to_owned(),
        principal_type: ptype,
        principal_id: pid.to_owned(),
        policy_version: version,
        prev_hash: prev,
        key_epoch: 1,
        state_hash: sh.to_owned(),
        key_fingerprint: h("pk-fp"),
    })
}

pub(super) fn verify_single_response(
    manifest: &Arc<TransparencyTrustManifest>,
    method: HttpMethod,
    path: &str,
    req_body: Option<&Value>,
    resp_body: &Value,
) -> Result<WireVerifyStep, SyncError> {
    let mut db = open_db();
    let mut req = HttpRequest {
        method,
        url: format!("{API_ORIGIN}{path}"),
        headers: Vec::new(),
        body: req_body.map_or_else(Vec::new, |b| serde_json::to_vec(b).unwrap()),
    };
    let flight = prepare_transparency_request_dyn(&mut db, manifest, &mut req, path, req_body)?
        .expect("route must be classified");
    start_transparency_response_verify_dyn(&mut db, Arc::clone(manifest), flight, resp_body, meta())
}

pub(super) fn proof_json(fx: &EngineLogFixture, idxs: &[usize]) -> Value {
    let ts = fx.tree_size();
    envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((ts, ts), (0, 0), NOW_UNIX - 5, idxs, ts)],
    })
}

fn append_provisioning_leaves(
    fx: &mut EngineLogFixture,
    user_id: &str,
    pop_leaf: &TransparencyLeaf,
    dev_sh: &str,
    (root_mh, org_meta_mh, sys_mh, doc_mh): (&str, &str, &str, &str),
    dek_bh: String,
) -> [usize; 7] {
    let dev_leaf = TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
        user_id: user_id.to_owned(),
        device_state_version: 1,
        prev_hash: None,
        state_hash: dev_sh.to_owned(),
        key_epoch: 1,
        user_encryption_key_fingerprint: h("uek-1"),
    });
    let bundle_leaf = TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
        document_id: "doc-root".to_owned(),
        organization_id: "org-1".to_owned(),
        content_key_epoch: 1,
        prev_hash: None,
        bundle_hash: dek_bh,
        link_set_manifest_hash: doc_mh.to_owned(),
        content_key_commitment: h("comm-1"),
    });
    [
        fx.append(pop_leaf),
        fx.append(&dev_leaf),
        fx.append(&make_manifest_leaf(
            TransparencyManifestObjectKind::Container,
            "ctr-root",
            "org-1",
            1,
            None,
            root_mh,
        )),
        fx.append(&make_manifest_leaf(
            TransparencyManifestObjectKind::Container,
            "ctr-meta",
            "org-1",
            1,
            None,
            org_meta_mh,
        )),
        fx.append(&make_manifest_leaf(
            TransparencyManifestObjectKind::Container,
            "ctr-sys",
            "org-1",
            1,
            None,
            sys_mh,
        )),
        fx.append(&make_manifest_leaf(
            TransparencyManifestObjectKind::Document,
            "doc-root",
            "org-1",
            1,
            None,
            doc_mh,
        )),
        fx.append(&bundle_leaf),
    ]
}

#[test]
fn provisioning_root_metadata_access_state_hash_verifies_as_container_manifest() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x11; 32], "wit-1", [0x12; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let alice_uid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let (id_body, pop_leaf) = build_user_identity_payload(alice_uid, [0x13; 32]);
    let (root_mh, org_meta_mh, sys_mh, doc_mh) = (
        h("root-ctr"),
        h("org-meta-ctr"),
        h("sys-ctr"),
        h("root-doc"),
    );
    let (dev_state, dev_sh) = make_signed_device_state(alice_uid);
    let (org_st, org_pl) = make_genesis_policy_state("organization", "org-1", "org-1");
    let (adm_st, adm_pl) = make_genesis_policy_state("group", "grp-adm", "org-1");
    let (mem_st, mem_pl) = make_genesis_policy_state("group", "grp-mem", "org-1");
    let (dek_sb, dek_bh) = make_signed_dek_bundle("doc-root", "org-1", 1, &doc_mh, &h("comm-1"));
    let base_idxs = append_provisioning_leaves(
        &mut fx,
        alice_uid,
        &pop_leaf,
        &dev_sh,
        (&root_mh, &org_meta_mh, &sys_mh, &doc_mh),
        dek_bh,
    );
    let pol_idxs = [fx.append(&org_pl), fx.append(&adm_pl), fx.append(&mem_pl)];
    let mut idxs = base_idxs.to_vec();
    idxs.extend_from_slice(&pol_idxs);
    let req = json!({
        "rootIdentityPop": id_body["rootIdentityPop"],
        "initialUserDeviceState": { "link": { "state": dev_state } },
        "initialOrganizationPolicy": { "state": org_st },
        "initialAdminGroup": { "groupId": "grp-adm", "initialGroupPolicy": { "state": adm_st } },
        "initialMemberGroup": { "groupId": "grp-mem", "initialGroupPolicy": { "state": mem_st } },
        "initialRootMetadataDocument": { "contentKeyBundle": { "signedBundle": dek_sb } },
    });
    let resp = json!({
        "organizationId": "org-1",
        "rootContainerId": "ctr-root",
        "rootMetadataAccessEpoch": 1,
        "rootMetadataAccessStateHash": root_mh,
        "organizationMetadataContainer": {
            "container": { "containerId": "ctr-meta", "organizationId": "org-1",
                           "manifestHead": { "epoch": 1, "manifestHash": org_meta_mh } },
        },
        "systemContainers": [{
            "container": { "containerId": "ctr-sys", "organizationId": "org-1",
                           "manifestHead": { "epoch": 1, "manifestHash": sys_mh } },
        }],
        "rootMetadataDocument": { "id": "doc-root", "manifestHash": doc_mh },
        "transparencyProof": proof_json(&fx, &idxs),
    });

    for path in ["/auth/register", "/organizations"] {
        assert!(matches!(
            verify_single_response(&manifest, HttpMethod::Post, path, Some(&req), &resp).unwrap(),
            WireVerifyStep::Complete { .. }
        ));
    }

    let without = |drop_pos: usize| -> Vec<usize> {
        idxs.iter()
            .enumerate()
            .filter_map(|(i, &v)| (i != drop_pos).then_some(v))
            .collect()
    };
    let mut missing_dev = resp.clone();
    missing_dev["transparencyProof"] = proof_json(&fx, &without(1));
    let err = verify_single_response(
        &manifest,
        HttpMethod::Post,
        "/auth/register",
        Some(&req),
        &missing_dev,
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::TransparencyProofRefused(_)));

    let req_without_dev = json!({ "rootIdentityPop": id_body["rootIdentityPop"] });
    let err = verify_single_response(
        &manifest,
        HttpMethod::Post,
        "/auth/register",
        Some(&req_without_dev),
        &resp,
    )
    .unwrap_err();
    assert!(matches!(
        err,
        SyncError::TransparencyProofRefused(r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::InvalidShape)
    ));

    let mut missing_root = resp;
    missing_root["transparencyProof"] = proof_json(&fx, &without(2));
    let err = verify_single_response(
        &manifest,
        HttpMethod::Post,
        "/auth/register",
        Some(&req),
        &missing_root,
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::TransparencyProofRefused(_)));
}

#[test]
fn container_writer_projection_deletion_verifies_real_wire_shape_and_refuses_tamper() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x21; 32], "wit-1", [0x22; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let (anc_mh, term_mh) = (h("anc-ctr"), h("term-ctr"));
    let (del_event, del_ev_hash) = make_signed_access_event(
        "container.delete",
        "container",
        "ctr-del",
        "org-1",
        Some(&term_mh),
    );
    let purge_leaf = TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: "ctr-del".to_owned(),
        organization_id: "org-1".to_owned(),
        prev_hash: term_mh.clone(),
        event_hash: del_ev_hash,
        source_container_id: None,
    });
    let idxs = [
        fx.append(&make_manifest_leaf(
            TransparencyManifestObjectKind::Container,
            "ctr-del",
            "org-1",
            1,
            None,
            &term_mh,
        )),
        fx.append(&purge_leaf),
    ];
    let resp = json!({
        "bundles": {
            term_mh.clone(): {
                "manifestHash": term_mh,
                "state": { "containerId": "ctr-del", "organizationId": "org-1", "epoch": 1, "previousManifestHash": Value::Null },
            },
        },
        "policyEvidenceByOrganization": {},
        "results": [{
            "containerId": "ctr-del",
            "failure": { "code": "container_not_found", "error": "deleted", "status": 404 },
            "deletion": {
                "body": {},
                "containerManifestHistory": [],
                "event": del_event,
                "organizationId": "org-1",
                "path": [anc_mh, term_mh],
            },
        }],
        "transparencyProof": proof_json(&fx, &idxs),
    });

    assert!(matches!(
        verify_single_response(
            &manifest,
            HttpMethod::Post,
            "/containers/writer-projections/query",
            None,
            &resp,
        )
        .unwrap(),
        WireVerifyStep::Complete { .. }
    ));

    let mut missing_purge = resp;
    missing_purge["transparencyProof"] = proof_json(&fx, &[idxs[0]]);
    assert!(matches!(
        verify_single_response(
            &manifest,
            HttpMethod::Post,
            "/containers/writer-projections/query",
            None,
            &missing_purge,
        )
        .unwrap_err(),
        SyncError::TransparencyProofRefused(_)
    ));
}

#[test]
fn org_policy_history_succeeds_without_group_leaves() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x31; 32], "wit-1", [0x32; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let (org_sh1, org_sh2, grp_sh1) = (h("org-v1"), h("org-v2"), h("grp-v1"));
    let i_org1 = fx.append(&make_policy_leaf(
        "org-1",
        ManagedPrincipalKind::Organization,
        "org-1",
        1,
        None,
        &org_sh1,
    ));
    let i_org2 = fx.append(&make_policy_leaf(
        "org-1",
        ManagedPrincipalKind::Organization,
        "org-1",
        2,
        Some(org_sh1.clone()),
        &org_sh2,
    ));
    let history_resp = json!({
        "organizationId": "org-1",
        "stateHash": org_sh2,
        "evidence": {
            "organization": { "head": {
                "principalType": "organization", "principalId": "org-1",
                "version": 2, "stateHash": org_sh2, "keyEpoch": 1, "keyFingerprint": h("pk-fp"),
            }},
            "organizationPayloads": [{ "reference": {
                "principalType": "organization", "principalId": "org-1",
                "version": 1, "stateHash": org_sh1, "keyEpoch": 1, "keyFingerprint": h("pk-fp"),
            }}],
            "groups": [{ "head": {
                "principalType": "group", "principalId": "grp-1",
                "version": 1, "stateHash": grp_sh1, "keyEpoch": 1, "keyFingerprint": h("pk-fp"),
            }}],
        },
        "transparencyProof": proof_json(&fx, &[i_org1, i_org2]),
    });
    assert!(matches!(
        verify_single_response(
            &manifest,
            HttpMethod::Get,
            "/organizations/org-1/policy-history",
            None,
            &history_resp,
        )
        .unwrap(),
        WireVerifyStep::Complete { .. }
    ));
}

#[test]
fn policy_commit_enforces_container_mutation_manifest_head_fail_closed() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x33; 32], "wit-1", [0x34; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let (org_sh1, org_sh2, grp_sh1, ctr_mh1, ctr_mh2) = (
        h("org-v1"),
        h("org-v2"),
        h("grp-v1"),
        h("ctr-ep1"),
        h("ctr-ep2"),
    );
    let i_org2 = fx.append(&make_policy_leaf(
        "org-1",
        ManagedPrincipalKind::Organization,
        "org-1",
        2,
        Some(org_sh1),
        &org_sh2,
    ));
    let i_grp1 = fx.append(&make_policy_leaf(
        "org-1",
        ManagedPrincipalKind::Group,
        "grp-1",
        1,
        None,
        &grp_sh1,
    ));
    let i_ctr2 = fx.append(&make_manifest_leaf(
        TransparencyManifestObjectKind::Container,
        "ctr-1",
        "org-1",
        2,
        Some(ctr_mh1.clone()),
        &ctr_mh2,
    ));
    let commit_resp = json!({
        "organizationId": "org-1",
        "organizationPolicy": {
            "head": { "principalType": "organization", "principalId": "org-1",
                      "version": 2, "stateHash": org_sh2, "keyEpoch": 1, "keyFingerprint": h("pk-fp") },
            "containerMutations": [{
                "containerId": "ctr-1", "organizationId": "org-1",
                "manifestHead": { "epoch": 2, "manifestHash": ctr_mh2, "previousManifestHash": ctr_mh1 },
            }],
        },
        "groupPolicy": {
            "head": { "principalType": "group", "principalId": "grp-1",
                      "version": 1, "stateHash": grp_sh1, "keyEpoch": 1, "keyFingerprint": h("pk-fp") },
            "containerMutations": [],
        },
        "transparencyProof": proof_json(&fx, &[i_org2, i_grp1, i_ctr2]),
    });
    let path = "/organizations/org-1/groups/grp-1/policy-commit";
    assert!(matches!(
        verify_single_response(&manifest, HttpMethod::Put, path, None, &commit_resp).unwrap(),
        WireVerifyStep::Complete { .. }
    ));

    let mut omitted_ctr = commit_resp.clone();
    omitted_ctr["transparencyProof"] = proof_json(&fx, &[i_org2, i_grp1]);
    assert!(matches!(
        verify_single_response(&manifest, HttpMethod::Put, path, None, &omitted_ctr).unwrap_err(),
        SyncError::TransparencyProofRefused(_)
    ));

    let mut malformed = commit_resp;
    malformed["organizationPolicy"]["containerMutations"][0] = json!({ "containerId": "ctr-1" });
    assert!(matches!(
        verify_single_response(&manifest, HttpMethod::Put, path, None, &malformed).unwrap_err(),
        SyncError::TransparencyProofRefused(r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::InvalidShape)
    ));
}

fn drive_overflow_inclusions(
    fx: &EngineLogFixture,
    manifest: &Arc<TransparencyTrustManifest>,
    method: HttpMethod,
    path: &str,
    resp: &Value,
    overflow_indices: std::ops::Range<usize>,
) -> usize {
    let total = fx.tree_size();
    let proofs: Vec<_> = overflow_indices
        .map(|i| fx.inclusion_proof_hex(total, i))
        .collect();
    let mut db = open_db();
    let mut req = HttpRequest {
        method,
        url: format!("{API_ORIGIN}{path}"),
        headers: Vec::new(),
        body: Vec::new(),
    };
    let flight = prepare_transparency_request_dyn(&mut db, manifest, &mut req, path, None)
        .unwrap()
        .unwrap();
    let mut step =
        start_transparency_response_verify_dyn(&mut db, Arc::clone(manifest), flight, resp, meta())
            .unwrap();
    let mut fetched = 0_usize;
    while let WireVerifyStep::NeedFollowup { request, machine } = step {
        let (lh, li, audit) = proofs
            .iter()
            .find(|(lh, _, _)| request.url.contains(lh))
            .expect("expected overflow inclusion query");
        fetched += 1;
        let body = json!({
            "logId": GLOBAL_LOG, "treeSize": total, "leafHash": lh,
            "leafIndex": li, "auditPath": audit,
        });
        step = machine.advance(&mut db, &json_resp(200, &body)).unwrap();
    }
    assert!(matches!(step, WireVerifyStep::Complete { .. }));
    fetched
}

#[test]
fn container_mutation_overflow_1025_manifests_verifies_via_inclusion_followup() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x41; 32], "wit-1", [0x42; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let (primary_prev, primary_mh) = (h("primary-ep1"), h("primary-ep2"));
    let _ = fx.append(&make_manifest_leaf(
        TransparencyManifestObjectKind::Container,
        "ctr-primary",
        "org-1",
        2,
        Some(primary_prev.clone()),
        &primary_mh,
    ));
    let mut rekeys = Vec::with_capacity(MAX_ENVELOPE_INCLUSIONS);
    for i in 0..MAX_ENVELOPE_INCLUSIONS {
        let (cid, prev, mh) = (
            format!("ctr-desc-{i}"),
            h(&format!("desc-prev-{i}")),
            h(&format!("desc-mh-{i}")),
        );
        let _ = fx.append(&make_manifest_leaf(
            TransparencyManifestObjectKind::Container,
            &cid,
            "org-1",
            2,
            Some(prev.clone()),
            &mh,
        ));
        rekeys.push(json!({
            "containerId": cid,
            "organizationId": "org-1",
            "manifestHead": { "epoch": 2, "manifestHash": mh, "previousManifestHash": prev },
        }));
    }
    let inline: Vec<usize> = (0..MAX_ENVELOPE_INCLUSIONS).collect();
    let resp = json!({
        "containerId": "ctr-primary",
        "organizationId": "org-1",
        "manifestHead": { "epoch": 2, "manifestHash": primary_mh, "previousManifestHash": primary_prev },
        "containerRekeys": rekeys,
        "transparencyProof": proof_json(&fx, &inline),
    });
    let fetched = drive_overflow_inclusions(
        &fx,
        &manifest,
        HttpMethod::Post,
        "/containers/ctr-primary/rekey",
        &resp,
        MAX_ENVELOPE_INCLUSIONS..(MAX_ENVELOPE_INCLUSIONS + 1),
    );
    assert_eq!(fetched, 1);
}

#[test]
fn attachment_list_overflow_verifies_replacement_and_post_detach_rebind_via_followup() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x45; 32], "wit-1", [0x46; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let doc_mh = h("att-doc-mh");
    let mut items = Vec::with_capacity(MAX_ENVELOPE_INCLUSIONS + 2);
    let mut push_item =
        |idx: usize, prev_bind: Option<&str>, prev_ev: Option<String>, emit_prev: bool| {
            let (slot, blob, bind, ev_hash) = (
                format!("slot-{idx}"),
                format!("blob-{idx}"),
                format!("bind-{idx}"),
                h(&format!("ev-{idx}")),
            );
            let _ = fx.append(&TransparencyLeaf::AttachmentBindingEvent(
                AttachmentBindingEventLeaf {
                    organization_id: "org-1".to_owned(),
                    document_id: "doc-1".to_owned(),
                    slot_id_hash: compute_attachment_slot_id_hash("org-1", "doc-1", &slot).unwrap(),
                    blob_id: blob.clone(),
                    binding_id: bind.clone(),
                    previous_binding_id: prev_bind.map(str::to_owned),
                    event_type: TransparencyAttachmentEventType::Bind,
                    prev_hash: prev_ev.clone(),
                    event_hash: ev_hash.clone(),
                    document_manifest_hash: doc_mh.clone(),
                },
            ));
            let mut obj = json!({
                "slotId": slot, "blobId": blob, "bindingId": bind,
                "previousBindingId": prev_bind, "documentManifestHash": doc_mh,
                "blobKekTargets": { "organizationId": "org-1" },
                "bindingEvent": { "eventHash": ev_hash },
            });
            if emit_prev {
                obj["previousEventHash"] = prev_ev.map_or(Value::Null, Value::String);
            }
            items.push(obj);
        };
    for i in 0..MAX_ENVELOPE_INCLUSIONS {
        push_item(i, None, None, false);
    }
    push_item(
        MAX_ENVELOPE_INCLUSIONS,
        Some("bind-old"),
        Some(h("ev-old")),
        true,
    );
    push_item(
        MAX_ENVELOPE_INCLUSIONS + 1,
        None,
        Some(h("ev-detach")),
        true,
    );

    let inline: Vec<usize> = (0..MAX_ENVELOPE_INCLUSIONS).collect();
    let resp = json!({ "attachments": items, "transparencyProof": proof_json(&fx, &inline) });
    let path = "/documents/doc-1/attachments";
    let fetched = drive_overflow_inclusions(
        &fx,
        &manifest,
        HttpMethod::Get,
        path,
        &resp,
        MAX_ENVELOPE_INCLUSIONS..(MAX_ENVELOPE_INCLUSIONS + 2),
    );
    assert_eq!(fetched, 2);

    let mut missing_hint = resp;
    missing_hint["attachments"][MAX_ENVELOPE_INCLUSIONS + 1]
        .as_object_mut()
        .unwrap()
        .remove("previousEventHash");
    assert!(matches!(
        verify_single_response(&manifest, HttpMethod::Get, path, None, &missing_hint).unwrap_err(),
        SyncError::TransparencyProofRefused(_)
    ));
}

#[test]
fn policy_evidence_v2_overflow_verifies_via_inclusion_followup_and_refuses_missing_hint() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x47; 32], "wit-1", [0x48; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let mut payloads = Vec::with_capacity(MAX_ENVELOPE_INCLUSIONS + 1);
    let mut prev = h("org-v1");
    for i in 0..=MAX_ENVELOPE_INCLUSIONS {
        let version = u64::try_from(i + 2).unwrap();
        let sh = h(&format!("org-v{version}"));
        let _ = fx.append(&make_policy_leaf(
            "org-1",
            ManagedPrincipalKind::Organization,
            "org-1",
            version,
            Some(prev.clone()),
            &sh,
        ));
        let mut entry = json!({
            "reference": {
                "principalType": "organization", "principalId": "org-1",
                "version": version, "stateHash": sh, "keyEpoch": 1, "keyFingerprint": h("pk-fp"),
            },
            "payload": Value::Null,
        });
        if i == MAX_ENVELOPE_INCLUSIONS {
            entry["previousStateHash"] = json!(prev);
        }
        payloads.push(entry);
        prev = sh;
    }
    let inline: Vec<usize> = (0..MAX_ENVELOPE_INCLUSIONS).collect();
    let resp = json!({
        "bundles": {},
        "policyEvidenceByOrganization": {
            "org-1": { "organization": Value::Null, "groups": [], "organizationPayloads": payloads },
        },
        "results": [],
        "transparencyProof": proof_json(&fx, &inline),
    });
    let path = "/containers/writer-projections/query";
    let fetched = drive_overflow_inclusions(
        &fx,
        &manifest,
        HttpMethod::Post,
        path,
        &resp,
        MAX_ENVELOPE_INCLUSIONS..(MAX_ENVELOPE_INCLUSIONS + 1),
    );
    assert_eq!(fetched, 1);

    let mut missing_hint = resp;
    missing_hint["policyEvidenceByOrganization"]["org-1"]["organizationPayloads"]
        [MAX_ENVELOPE_INCLUSIONS]
        .as_object_mut()
        .unwrap()
        .remove("previousStateHash");
    assert!(matches!(
        verify_single_response(&manifest, HttpMethod::Post, path, None, &missing_hint).unwrap_err(),
        SyncError::TransparencyProofRefused(_)
    ));
}
