#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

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
    ChildContainerCreateInput, ContainerCreatePlan, ContainerRotationPlanInput,
    MetadataDocumentCreatePlan, build_child_container_create_plan, build_container_rekey_plan,
    build_metadata_document_create_plan,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_with_writer,
    sign_document_link_manifest,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_ctx, make_root_plan,
    signer_keys_for, status_resp,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_founder};

struct FrontierFixture {
    doc_plan: MetadataDocumentCreatePlan,
    proj_v2: Value,
    proj_v3: Value,
    v2_target_hash: String,
    v3_target_hash: String,
    doc_v2_mh: String,
}

fn rekey_once(
    rng: &mut SplitMixRng,
    projection: &Value,
    alice: &UserActor,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
) -> crate::sync::mutations::ContainerRotationPlan {
    let empty_keks = StringMap::new();
    build_container_rekey_plan(
        &PureRustBulkCrypto,
        rng,
        &ContainerRotationPlanInput {
            projection,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks: &empty_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap()
}

fn build_frontier_refresh_fixture(
    rng: &mut SplitMixRng,
    alice: &UserActor,
    bob: &UserActor,
    root: &ContainerCreatePlan,
    other: &ContainerCreatePlan,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
) -> FrontierFixture {
    let doc_plan =
        build_metadata_document_create_plan(rng, root, &alice.author, ctx.now_iso).unwrap();
    let (root_shared, _) =
        share_container_with_writer(rng, &root.writer_projection, alice, bob, ctx.now_iso);
    let root_v2 = rekey_once(rng, &root_shared, alice, ctx);
    let root_v3 = rekey_once(rng, &root_v2.writer_projection, alice, ctx);
    let mut stale_ckb = doc_plan.request["contentKeyBundle"].clone();
    stale_ckb["documentId"] = json!(doc_plan.document_id);

    let targets_v2 = json!([{
        "containerId": "ctr-root",
        "containerManifestHash": root_v2.head.manifest_hash,
        "containerKeyEpochId": root_v2.container_key_epoch_id,
        "containerKeyEpoch": 2,
    }]);
    let v2_target_hash = compute_document_content_key_target_hash(&targets_v2).unwrap();
    let proj_v2 = json!({
        "documentId": doc_plan.document_id,
        "documentManifest": doc_plan.manifest_bundle,
        "authorizingContainerPaths": [root_v2.writer_projection],
        "linkedContainerPublicPaths": [],
        "contentKeyBundle": stale_ckb,
        "documentKekTargets": {
            "linkSetManifestHash": doc_plan.manifest_hash,
            "documentKeyTargetHash": v2_target_hash,
            "targets": targets_v2,
        },
    });
    let (doc_v2_manifest, doc_v2_mh) = sign_document_link_manifest(
        rng,
        &doc_plan,
        &root_v3.head.manifest_hash,
        "ctr-other",
        &other.head.manifest_hash,
        bob,
        ctx.now_iso,
    );
    let targets_v3 = json!([
        {
            "containerId": "ctr-other",
            "containerManifestHash": other.head.manifest_hash,
            "containerKeyEpochId": other.container_key_epoch_id,
            "containerKeyEpoch": 1,
        },
        {
            "containerId": "ctr-root",
            "containerManifestHash": root_v3.head.manifest_hash,
            "containerKeyEpochId": root_v3.container_key_epoch_id,
            "containerKeyEpoch": 3,
        },
    ]);
    let v3_target_hash = compute_document_content_key_target_hash(&targets_v3).unwrap();
    assert_ne!(v3_target_hash, v2_target_hash);
    assert_ne!(doc_v2_mh, doc_plan.manifest_hash);
    let proj_v3 = json!({
        "documentId": doc_plan.document_id,
        "documentManifest": doc_v2_manifest,
        "documentManifestHistory": [doc_plan.manifest_bundle],
        "authorizingContainerPaths": [root_v3.writer_projection],
        "linkedContainerPublicPaths": [{
            "containerId": "ctr-other",
            "containerKeyEpoch": 1,
            "path": other.writer_projection["path"],
        }],
        "contentKeyBundle": stale_ckb,
        "documentKekTargets": {
            "linkSetManifestHash": doc_v2_mh,
            "documentKeyTargetHash": v3_target_hash,
            "targets": targets_v3,
        },
    });
    FrontierFixture {
        doc_plan,
        proj_v2,
        proj_v3,
        v2_target_hash,
        v3_target_hash,
        doc_v2_mh,
    }
}

fn queue_local_note_update(db: &mut NativeSqliteConnection, update_id: &str, now_iso: &str) {
    let loro = create_document_with_peer_id(202).unwrap();
    initialize_document_kind(&loro, "note").unwrap();
    set_document_text(&loro, "Frontier refreshed").unwrap();
    let blob = export_updates_since(&loro, None).unwrap();
    let vv = encode_version_vector(&loro);
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: "hist-refresh-1".to_owned(),
            app_kind: "note".to_owned(),
            local_id: "local-note-ref".to_owned(),
            update_data: encode_base64(&blob),
            created_at: now_iso.to_owned(),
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

#[test]
fn document_push_heal_refreshes_frontier_target_and_manifest_hashes_after_409() {
    let dir = TempTestDir::new("doc-frontier-refresh");
    let mut db = open_chacha_db(&dir, "client.db", 11);
    // Simplified: a real organization has no root folders by two people.
    seed_founder(&mut db, "org-1", "bob");
    let crypto = PureRustBulkCrypto;
    let mut key_rng = TestRng(97);
    let mut rng = SplitMixRng(0xBEEF_0000_0000_0002);
    let alice = UserActor::new(&mut key_rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut key_rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut key_rng, "org-1", "ctr-root", &alice);
    let other = make_root_plan(&mut key_rng, "org-1", "ctr-other", &bob);
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([
        ("alice".to_owned(), alice.target.clone()),
        ("bob".to_owned(), bob.target.clone()),
    ]);
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice, &bob]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let mut known_keks = StringMap::new();
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(11_000);

    let fx = build_frontier_refresh_fixture(&mut rng, &alice, &bob, &root, &other, &ctx);
    let update_id = "44444444-4444-4444-8444-444444444444";
    queue_local_note_update(&mut db, update_id, ctx.now_iso);

    let mut first_sync = true;
    let did = fx.doc_plan.document_id.clone();
    let proj_v3 = fx.proj_v3;
    let expected_target_hash = fx.v3_target_hash;
    let expected_manifest_hash = fx.doc_v2_mh;
    let mut http = DynamicMockHttp::new(move |req| {
        handle_409_refresh_request(
            req,
            &mut first_sync,
            &did,
            update_id,
            &proj_v3,
            &expected_target_hash,
            &expected_manifest_hash,
        )
    });
    let mut client = authed_mock_client(&mut http, &clock);
    let base_frontier = DocumentPullFrontier {
        document_id: fx.doc_plan.document_id.clone(),
        expected_link_set_manifest_hash: fx.doc_plan.manifest_hash,
        content_key_epoch: 1,
        expected_target_hash: fx.v2_target_hash,
        local_version_vector: None,
        max_page_updates: Some(64),
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let res = push_queued_document_updates_with_heal(
        &mut db,
        &mut client,
        &crypto,
        &mut rng,
        &mut held,
        "note",
        "local-note-ref",
        &fx.doc_plan.document_id,
        fx.proj_v2,
        &base_frontier,
        0,
        &ctx,
        &mut known_keks,
    )
    .unwrap();
    assert!(matches!(
        res.outcome,
        DocumentPushOutcome::Synced {
            settled_count: 1,
            ..
        }
    ));
}

fn sync_ok_resp(did: &str, update_id: &str, lsn: &str) -> tearleads_client::ports::HttpResponse {
    json_resp(
        200,
        &json!({
            "documentId": did,
            "acceptedOutgoingUpdateIds": [update_id],
            "commitLsn": lsn,
            "commitLsnMode": "tracked",
            "contentKeyBundles": [],
            "pullPage": {
                "hasMore": false,
                "nextCursor": Value::Null,
                "throughUpdateCount": 0,
                "throughUpdateId": Value::Null,
            },
            "updates": [],
        }),
    )
}

fn handle_409_refresh_request(
    req: &tearleads_client::ports::HttpRequest,
    first_sync: &mut bool,
    did: &str,
    update_id: &str,
    proj_v3: &Value,
    expected_target_hash: &str,
    expected_manifest_hash: &str,
) -> tearleads_client::ports::HttpResponse {
    if req.url.ends_with("/documents/writer-projections/query") {
        return encode_document_query_response(proj_v3);
    }
    assert!(req.url.contains("/sync"));
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    if *first_sync {
        *first_sync = false;
        return status_resp(
            409,
            &json!({
                "code": "document_sync_descendant_rekeys_required",
                "error": "refresh targets after repair",
            }),
        );
    }
    assert_eq!(body["expectedTargetHash"], expected_target_hash);
    assert_eq!(body["expectedLinkSetManifestHash"], expected_manifest_hash);
    assert_eq!(body["contentKeyBundle"]["targetHash"], expected_target_hash);
    assert_eq!(
        body["outgoingUpdates"][0]["writeHeader"]["targetHash"],
        expected_target_hash
    );
    assert_eq!(
        body["outgoingUpdates"][0]["writeHeader"]["accessManifestHash"],
        expected_manifest_hash
    );
    sync_ok_resp(did, update_id, "0/200")
}

#[test]
fn document_push_heal_refetches_stale_doc_when_ancestor_already_repaired_elsewhere() {
    let dir = TempTestDir::new("doc-already-repaired");
    let mut db = open_chacha_db(&dir, "client.db", 14);
    let crypto = PureRustBulkCrypto;
    let mut key_rng = TestRng(121);
    let mut rng = SplitMixRng(0xCAFE_0000_0000_0004);
    let alice = UserActor::new(&mut key_rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut key_rng, "org-1", "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let mut user_targets = StringMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let mut known_keks = StringMap::new();
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(14_000);

    // Build root -> mid, doc in mid, then root rekeys (root_v2) leaving stale_mid_proj stale,
    // AND another peer has already repaired mid on the server (fresh_mid_v2)!
    let mid = build_child_container_create_plan(
        &crypto,
        &mut rng,
        &ChildContainerCreateInput {
            container_id: Some("ctr-mid"),
            metadata_document_id: Some("meta-mid"),
            system_slot: None,
            parent_projection: &root.writer_projection,
            initial_group_grants: &[],
            author: &alice.author,
            caller_keys: &caller_keys,
            group_policies: &group_policies,
            known_keks: &known_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let doc_plan =
        build_metadata_document_create_plan(&mut rng, &mid, &alice.author, ctx.now_iso).unwrap();
    let root_v2 = rekey_once(&mut rng, &root.writer_projection, &alice, &ctx);
    let mut stale_mid_proj = mid.writer_projection.clone();
    stale_mid_proj["path"][0] = root_v2.writer_projection["path"][0].clone();
    stale_mid_proj["containerKeks"][0] = root_v2.writer_projection["containerKeks"][0].clone();
    let fresh_mid_v2 = rekey_once(&mut rng, &stale_mid_proj, &alice, &ctx);

    let (stale_doc_proj, fresh_doc_proj, fresh_target_hash) =
        build_repaired_elsewhere_doc_projections(&doc_plan, &stale_mid_proj, &fresh_mid_v2);
    let update_id = "66666666-6666-4666-8666-666666666666";
    queue_local_note_update(&mut db, update_id, ctx.now_iso);

    let server_mid = fresh_mid_v2.writer_projection;
    let did = doc_plan.document_id.clone();
    let mut http = DynamicMockHttp::new(move |req| {
        handle_repaired_elsewhere_request(
            req,
            &server_mid,
            &fresh_doc_proj,
            &did,
            update_id,
            &fresh_target_hash,
        )
    });
    let mut client = authed_mock_client(&mut http, &clock);
    let base_frontier = DocumentPullFrontier {
        document_id: doc_plan.document_id.clone(),
        expected_link_set_manifest_hash: doc_plan.manifest_hash,
        content_key_epoch: 1,
        expected_target_hash: "stale".to_owned(),
        local_version_vector: None,
        max_page_updates: Some(64),
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let res = push_queued_document_updates_with_heal(
        &mut db,
        &mut client,
        &crypto,
        &mut rng,
        &mut held,
        "note",
        "local-note-ref",
        &doc_plan.document_id,
        stale_doc_proj,
        &base_frontier,
        0,
        &ctx,
        &mut known_keks,
    )
    .unwrap();
    assert_eq!(res.repaired_containers, Vec::<String>::new());
    assert!(res.healed_material.is_some());
    assert!(matches!(
        res.outcome,
        DocumentPushOutcome::Synced {
            settled_count: 1,
            ..
        }
    ));
}

fn handle_repaired_elsewhere_request(
    req: &tearleads_client::ports::HttpRequest,
    server_mid: &Value,
    fresh_doc_proj: &Value,
    did: &str,
    update_id: &str,
    fresh_target_hash: &str,
) -> tearleads_client::ports::HttpResponse {
    if req.url.ends_with("/containers/writer-projections/query") {
        return encode_container_query_response(&[server_mid]);
    }
    if req.url.ends_with("/documents/writer-projections/query") {
        return encode_document_query_response(fresh_doc_proj);
    }
    assert!(req.url.contains("/sync"), "unexpected url {}", req.url);
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    assert_eq!(body["contentKeyBundle"]["contentKeyEpoch"], 2);
    assert_eq!(body["expectedTargetHash"], fresh_target_hash);
    sync_ok_resp(did, update_id, "0/300")
}

fn build_repaired_elsewhere_doc_projections(
    doc_plan: &MetadataDocumentCreatePlan,
    stale_mid_proj: &Value,
    fresh_mid_v2: &crate::sync::mutations::ContainerRotationPlan,
) -> (Value, Value, String) {
    let mut stale_ckb = doc_plan.request["contentKeyBundle"].clone();
    stale_ckb["documentId"] = json!(doc_plan.document_id);
    let build = |auth_proj: &Value, mh: &Value, ep_id: &Value, ep: u32| {
        let targets = json!([{
            "containerId": "ctr-mid", "containerManifestHash": mh,
            "containerKeyEpochId": ep_id, "containerKeyEpoch": ep,
        }]);
        let th = compute_document_content_key_target_hash(&targets).unwrap();
        let proj = json!({
            "documentId": doc_plan.document_id, "documentManifest": doc_plan.manifest_bundle,
            "authorizingContainerPaths": [auth_proj], "linkedContainerPublicPaths": [],
            "contentKeyBundle": stale_ckb,
            "documentKekTargets": {
                "linkSetManifestHash": doc_plan.manifest_hash,
                "documentKeyTargetHash": th, "targets": targets,
            },
        });
        (proj, th)
    };
    let (stale_doc_proj, _) = build(
        stale_mid_proj,
        &stale_mid_proj["path"][1]["manifestHash"],
        &stale_mid_proj["containerKeks"][1]["containerKeyEpochId"],
        1,
    );
    let (fresh_doc_proj, fresh_th) = build(
        &fresh_mid_v2.writer_projection,
        &json!(fresh_mid_v2.head.manifest_hash),
        &json!(fresh_mid_v2.container_key_epoch_id),
        2,
    );
    (stale_doc_proj, fresh_doc_proj, fresh_th)
}
