#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_core::canonical::StringMap;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::document_push::DocumentPushOutcome;
use crate::sync::document_stale_heal::push_queued_document_updates_with_heal;
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::mutations::{
    ChildContainerCreateInput, ContainerRotationPlanInput, MetadataDocumentCreatePlan,
    build_child_container_create_plan, build_container_rekey_plan,
    build_metadata_document_create_plan, derive_container_manifest_from_state,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, ack_from_mutation_request, authed_mock_client,
    make_ctx, make_root_plan, signer_keys_for,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[derive(Clone)]
struct DocPlanSnapshot {
    document_id: String,
    manifest_hash: String,
    manifest_bundle: Value,
    content_key_bundle: Value,
}

impl DocPlanSnapshot {
    fn from_plan(plan: &MetadataDocumentCreatePlan) -> Self {
        Self {
            document_id: plan.document_id.clone(),
            manifest_hash: plan.manifest_hash.clone(),
            manifest_bundle: plan.manifest_bundle.clone(),
            content_key_bundle: plan.request["contentKeyBundle"].clone(),
        }
    }
}

fn build_stale_mid_and_doc(
    crypto: PureRustBulkCrypto,
    rng: &mut SplitMixRng,
    alice: &UserActor,
    root_proj: &Value,
    now_iso: &str,
) -> (Value, DocPlanSnapshot) {
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let empty_policies = StringMap::new();
    let empty_keks = StringMap::new();
    let mid = build_child_container_create_plan(
        &crypto,
        rng,
        &ChildContainerCreateInput {
            container_id: Some("ctr-mid"),
            metadata_document_id: Some("meta-mid"),
            system_slot: None,
            parent_projection: root_proj,
            initial_group_grants: &[],
            author: &alice.author,
            caller_keys: &caller_keys,
            group_policies: &empty_policies,
            known_keks: &empty_keks,
            signed_at: now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let doc_plan = build_metadata_document_create_plan(rng, &mid, &alice.author, now_iso).unwrap();
    let root_v2 = build_container_rekey_plan(
        &crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: root_proj,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: &caller_keys,
            user_targets: &user_targets,
            group_policies: &empty_policies,
            known_keks: &empty_keks,
            signed_at: now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let mut stale_mid = mid.writer_projection;
    stale_mid["path"][0] = root_v2.writer_projection["path"][0].clone();
    stale_mid["containerKeks"][0] = root_v2.writer_projection["containerKeks"][0].clone();
    (stale_mid, DocPlanSnapshot::from_plan(&doc_plan))
}

fn queue_note_update(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    update_id: &str,
    now: &str,
) {
    let loro = create_document_with_peer_id(303).unwrap();
    initialize_document_kind(&loro, "note").unwrap();
    set_document_text(&loro, "Rekeyed ancestor then healed").unwrap();
    let blob = export_updates_since(&loro, None).unwrap();
    let vv = encode_version_vector(&loro);
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: "hist-real-rekey-1".to_owned(),
            app_kind: "note".to_owned(),
            local_id: "local-note-rekey".to_owned(),
            update_data: encode_base64(&blob),
            created_at: now.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: update_id.to_owned(),
                partial: Some(PartialVersionRange {
                    start_version_vector: String::new(),
                    end_version_vector: vv,
                }),
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
}

fn build_doc_proj_for_mid(doc: &DocPlanSnapshot, mid_proj: &Value, mid_key_epoch: u32) -> Value {
    let mut ckb = doc.content_key_bundle.clone();
    ckb["documentId"] = json!(doc.document_id);
    let targets = json!([{
        "containerId": "ctr-mid",
        "containerManifestHash": mid_proj["path"][1]["manifestHash"],
        "containerKeyEpochId": mid_proj["containerKeks"][1]["containerKeyEpochId"],
        "containerKeyEpoch": mid_key_epoch,
    }]);
    let th = compute_document_content_key_target_hash(&targets).unwrap();
    json!({
        "documentId": doc.document_id,
        "documentManifest": doc.manifest_bundle,
        "authorizingContainerPaths": [mid_proj],
        "linkedContainerPublicPaths": [],
        "contentKeyBundle": ckb,
        "documentKekTargets": {
            "linkSetManifestHash": doc.manifest_hash,
            "documentKeyTargetHash": th,
            "targets": targets,
        },
    })
}

fn advance_mid_projection(prev_proj: &Value, req: &Value, ack: &Value) -> Value {
    let prev_leaf = &prev_proj["path"][1];
    let prev_st = &prev_leaf["state"];
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1,
        "containerId": prev_st["containerId"],
        "organizationId": prev_st["organizationId"],
        "epoch": prev_st["epoch"].as_u64().unwrap() + 1,
        "previousManifestHash": prev_leaf["manifestHash"],
        "eventHash": ack["eventHash"],
        "parentContainerId": prev_st["parentContainerId"],
        "parentManifestHash": req["body"]["parentManifestHash"],
        "metadataDocumentId": prev_st["metadataDocumentId"],
        "systemSlot": prev_st["systemSlot"],
        "containerKeyEpochId": req["body"]["containerKeyEpochId"],
        "containerKeyPublicKey": req["body"]["containerKeyPublicKey"],
        "directGrants": prev_st["directGrants"],
        "referencedPrincipalHeads": req["body"]["referencedPrincipalHeads"],
        "referencedUserDeviceHeads": req["body"]["referencedUserDeviceHeads"],
    }))
    .unwrap();
    let mut out = prev_proj.clone();
    out["path"][1] = json!({
        "event": { "body": req["body"], "event": req["event"], "eventHash": ack["eventHash"] },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let mut hist = vec![prev_leaf.clone()];
    hist.extend(
        prev_proj["containerKeks"][1]["containerManifestHistory"]
            .as_array()
            .unwrap()
            .iter()
            .cloned(),
    );
    out["containerKeks"][1] = json!({
        "containerId": prev_st["containerId"],
        "accessManifestHash": derived.manifest_hash,
        "containerKeyEpoch": ack["containerKek"]["containerKeyEpoch"],
        "containerKeyEpochId": ack["containerKek"]["containerKeyEpochId"],
        "containerManifestHistory": hist,
        "keyEpoch": req["keyEpoch"],
        "keyEpochHash": ack["containerKek"]["keyEpochHash"],
        "keyring": req["keyring"],
        "keyTargetHash": ack["containerKek"]["keyTargetHash"],
        "parentContainerKeyEpochId": ack["containerKek"]["parentContainerKeyEpochId"],
        "recipientTargets": Value::Null,
        "wraps": req["wraps"],
    });
    out
}

fn build_rekey_and_sync_http(
    stale_mid: Value,
    doc: DocPlanSnapshot,
    update_id: &'static str,
) -> DynamicMockHttp<impl FnMut(&HttpRequest) -> HttpResponse> {
    let live_mid = RefCell::new(stale_mid);
    let rekey_posts = RefCell::new(0_usize);
    DynamicMockHttp::new(move |req| {
        if req.url.ends_with("/containers/writer-projections/query") {
            return encode_container_query_response(&[&live_mid.borrow()]);
        }
        if req.url.ends_with("/containers/ctr-mid/rekey") {
            *rekey_posts.borrow_mut() += 1;
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            let prev_proj = live_mid.borrow().clone();
            let prev_st = &prev_proj["path"][1]["state"];
            let ack = ack_from_mutation_request(&body, Some(prev_st), None, None, None);
            *live_mid.borrow_mut() = advance_mid_projection(&prev_proj, &body, &ack);
            return json_resp(200, &ack);
        }
        if req.url.ends_with("/documents/writer-projections/query") {
            assert_eq!(*rekey_posts.borrow(), 1);
            let fresh_doc = build_doc_proj_for_mid(&doc, &live_mid.borrow(), 2);
            return encode_document_query_response(&fresh_doc);
        }
        assert!(req.url.contains("/sync"), "unexpected url {}", req.url);
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        assert_eq!(body["contentKeyBundle"]["contentKeyEpoch"], 2);
        json_resp(
            200,
            &json!({
                "documentId": doc.document_id,
                "acceptedOutgoingUpdateIds": [update_id],
                "commitLsn": "0/400",
                "commitLsnMode": "tracked",
                "contentKeyBundles": [],
                "pullPage": {
                    "hasMore": false, "nextCursor": Value::Null,
                    "throughUpdateCount": 0, "throughUpdateId": Value::Null,
                },
                "updates": [],
            }),
        )
    })
}

#[test]
fn document_push_heal_actually_rekeys_stale_ancestor_refetches_and_heals() {
    let dir = TempTestDir::new("doc-real-ancestor-rekey");
    let mut db = open_chacha_db(&dir, "client.db", 19);
    let crypto = PureRustBulkCrypto;
    let mut key_rng = TestRng(151);
    let mut rng = SplitMixRng(0xFEED_0000_0000_0009);
    let alice = UserActor::new(&mut key_rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut key_rng, "org-1", "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let (stale_mid, doc) = build_stale_mid_and_doc(
        crypto,
        &mut rng,
        &alice,
        &root.writer_projection,
        ctx.now_iso,
    );
    let update_id = "88888888-8888-4888-8888-888888888888";
    queue_note_update(&mut db, update_id, ctx.now_iso);
    let stale_doc_proj = build_doc_proj_for_mid(&doc, &stale_mid, 1);

    let mut http = build_rekey_and_sync_http(stale_mid, doc.clone(), update_id);
    let clock = FixedClock(19_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let frontier = DocumentPullFrontier {
        document_id: doc.document_id.clone(),
        expected_link_set_manifest_hash: doc.manifest_hash,
        content_key_epoch: 1,
        expected_target_hash: "stale".to_owned(),
        local_version_vector: None,
        max_page_updates: Some(64),
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let mut known_keks = StringMap::new();
    let mut held = HeldProjectionCitations::default();
    let res = push_queued_document_updates_with_heal(
        &mut db,
        &mut client,
        &crypto,
        &mut rng,
        &mut held,
        "note",
        "local-note-rekey",
        &doc.document_id,
        stale_doc_proj,
        &frontier,
        0,
        &ctx,
        &mut known_keks,
    )
    .unwrap();
    assert_eq!(res.repaired_containers, vec!["ctr-mid".to_owned()]);
    assert!(res.healed_material.is_some());
    assert!(matches!(
        res.outcome,
        DocumentPushOutcome::Synced {
            settled_count: 1,
            ..
        }
    ));
}
