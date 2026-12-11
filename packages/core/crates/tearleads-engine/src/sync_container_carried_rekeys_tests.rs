#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::mutations::{
    CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED, CODE_DOCUMENT_SYNC_DESCENDANT_REKEYS_REQUIRED,
    ChildContainerCreateInput, ContainerRotationPlanInput, ContainerShareRecipient,
    MAX_ROTATION_CONTAINER_REKEYS, build_child_container_create_plan, build_container_rekey_plan,
    parse_descendant_rekeys_required, plan_carried_descendant_rekeys, rebase_on_deepest_ancestor,
    rekey_container, share_container,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[test]
fn carried_descendant_rekeys_on_409_and_cap_enforcement() {
    let dir = TempTestDir::new("ctr-carried-rekeys");
    let mut db = open_chacha_db(&dir, "client.db", 5);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(53);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);

    let caller_keys = alice.caller_keys();
    let mut user_targets = BTreeMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    let group_policies = BTreeMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let mut known_keks = BTreeMap::new();
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(5_000);

    let (mid, leaf) = build_three_level_children(&mut rng, &alice, &root, &ctx);
    assert!(known_keks.is_empty());

    let (root_s, mid_s, leaf_s) = (
        root.head.state.clone(),
        mid.head.state.clone(),
        leaf.head.state.clone(),
    );
    let (mid_p, leaf_p) = (
        mid.writer_projection.clone(),
        leaf.writer_projection.clone(),
    );
    let mut first_attempt = true;
    let mut http = DynamicMockHttp::new(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        if req.url.ends_with("/containers/writer-projections/query") {
            return encode_container_query_response(&[&mid_p, &leaf_p]);
        }
        assert!(req.url.ends_with("/containers/ctr-root/rekey"));
        if first_attempt {
            first_attempt = false;
            return status_resp(
                409,
                &json!({
                    "code": CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED,
                    "error": "descendants must rekey",
                    "requiredContainerIds": ["ctr-mid", "ctr-leaf"],
                }),
            );
        }
        let carried = body["containerRekeys"].as_array().unwrap();
        assert_eq!(carried.len(), 2);
        assert_eq!(carried[0]["event"]["objectId"], "ctr-mid");
        assert_eq!(carried[1]["event"]["objectId"], "ctr-leaf");
        let mut ack = ack_from_mutation_request(&body, Some(&root_s), None, None, None);
        let mid_ack =
            ack_from_mutation_request(&carried[0], Some(&mid_s), None, Some("ctr-root"), None);
        let leaf_ack =
            ack_from_mutation_request(&carried[1], Some(&leaf_s), None, Some("ctr-mid"), None);
        ack["containerRekeys"] = json!([mid_ack, leaf_ack]);
        json_resp(200, &ack)
    });
    let mut client = authed_mock_client(&mut http, &clock);

    let rotated = rekey_container(
        &mut db,
        &mut client,
        &crypto,
        &mut rng,
        &mut held,
        &root.writer_projection,
        None,
        &ctx,
        &mut known_keks,
    )
    .unwrap();
    assert_eq!(rotated.ack.carried_rekeys.len(), 2);
    for cid in ["ctr-root", "ctr-mid", "ctr-leaf"] {
        assert_eq!(
            get_access_manifest_checkpoint(&mut db, "container", "org-1", cid)
                .unwrap()
                .unwrap()
                .epoch,
            2
        );
    }

    verify_carried_rekey_guards(
        &mut client,
        &mut rng,
        &mut held,
        &clock,
        &alice,
        &root.writer_projection,
        &mid.writer_projection,
        &leaf.writer_projection,
        &ctx,
        &known_keks,
    );
}

fn build_three_level_children(
    rng: &mut TestRng,
    alice: &UserActor,
    root: &crate::sync::mutations::ContainerCreatePlan,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
) -> (
    crate::sync::mutations::ContainerCreatePlan,
    crate::sync::mutations::ContainerCreatePlan,
) {
    let crypto = &PureRustBulkCrypto;
    let empty_keks = BTreeMap::new();
    let mid = build_child_container_create_plan(
        crypto,
        rng,
        &ChildContainerCreateInput {
            container_id: Some("ctr-mid"),
            metadata_document_id: Some("meta-mid"),
            system_slot: None,
            parent_projection: &root.writer_projection,
            initial_group_grants: &[],
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            group_policies: ctx.group_policies,
            known_keks: &empty_keks,
            signed_at: ctx.now_iso,
        },
    )
    .unwrap();
    let leaf = build_child_container_create_plan(
        crypto,
        rng,
        &ChildContainerCreateInput {
            container_id: Some("ctr-leaf"),
            metadata_document_id: Some("meta-leaf"),
            system_slot: None,
            parent_projection: &mid.writer_projection,
            initial_group_grants: &[],
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            group_policies: ctx.group_policies,
            known_keks: &empty_keks,
            signed_at: ctx.now_iso,
        },
    )
    .unwrap();
    (mid, leaf)
}

#[allow(clippy::too_many_arguments)]
fn verify_carried_rekey_guards<H: tearleads_client::ports::HttpPort>(
    client: &mut crate::sync::http::SyncHttpClient<'_, H, FixedClock>,
    rng: &mut TestRng,
    held: &mut HeldProjectionCitations,
    clock: &FixedClock,
    alice: &UserActor,
    root_proj: &Value,
    mid_proj: &Value,
    leaf_proj: &Value,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &BTreeMap<String, zeroize::Zeroizing<[u8; 32]>>,
) {
    let crypto = &PureRustBulkCrypto;
    // Cap enforcement: MAX_ROTATION_CONTAINER_REKEYS + 1 -> ContainerCarriedRekeyLimit!
    let primary_plan = build_container_rekey_plan(
        crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: root_proj,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks,
            signed_at: ctx.now_iso,
        },
    )
    .unwrap();
    let too_many: Vec<String> = (0..=MAX_ROTATION_CONTAINER_REKEYS)
        .map(|i| format!("ctr-d-{i}"))
        .collect();
    let cap_err = plan_carried_descendant_rekeys(
        client,
        crypto,
        rng,
        held,
        &primary_plan,
        &too_many,
        ctx,
        known_keks,
    )
    .unwrap_err();
    assert!(matches!(cap_err, SyncError::ContainerCarriedRekeyLimit));

    // Unrelated non-descendant & cross-org descendant MUST be refused!
    let other_root = make_root_plan(rng, "org-1", "ctr-unrelated", alice);
    let mut http_unrel = DynamicMockHttp::new(move |_| {
        encode_container_query_response(&[&other_root.writer_projection])
    });
    let mut c_unrel = authed_mock_client(&mut http_unrel, clock);
    assert!(matches!(
        plan_carried_descendant_rekeys(
            &mut c_unrel,
            crypto,
            rng,
            held,
            &primary_plan,
            &["ctr-unrelated".to_owned()],
            ctx,
            known_keks,
        ),
        Err(SyncError::Protocol(msg)) if msg.contains("does not sit below")
    ));

    let cross_org_mid = make_root_plan(rng, "org-other", "ctr-mid", alice).writer_projection;
    let mut http_xorg =
        DynamicMockHttp::new(move |_| encode_container_query_response(&[&cross_org_mid]));
    let mut c_xorg = authed_mock_client(&mut http_xorg, clock);
    assert!(matches!(
        plan_carried_descendant_rekeys(
            &mut c_xorg,
            crypto,
            rng,
            held,
            &primary_plan,
            &["ctr-mid".to_owned()],
            ctx,
            known_keks,
        ),
        Err(SyncError::Protocol(msg)) if msg.contains("organization")
    ));

    let deep =
        rebase_on_deepest_ancestor(leaf_proj, &[root_proj.clone(), mid_proj.clone()]).unwrap();
    assert_eq!(deep["path"].as_array().unwrap().len(), 3);
    assert!(rebase_on_deepest_ancestor(root_proj, std::slice::from_ref(mid_proj)).is_none());
}

#[test]
fn descendant_409_parser_and_share_target_mismatch_refused() {
    let doc_code_err = SyncError::HttpStatus {
        status: 409,
        code: Some(CODE_DOCUMENT_SYNC_DESCENDANT_REKEYS_REQUIRED.to_owned()),
        message: "doc sync".to_owned(),
        body: Some(json!({ "requiredContainerIds": ["ctr-1"] })),
        retry_after_ms: None,
    };
    assert_eq!(
        parse_descendant_rekeys_required(&doc_code_err).unwrap(),
        None
    );

    let missing_ids = SyncError::HttpStatus {
        status: 409,
        code: Some(CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED.to_owned()),
        message: "missing".to_owned(),
        body: Some(json!({})),
        retry_after_ms: None,
    };
    assert!(matches!(
        parse_descendant_rekeys_required(&missing_ids),
        Err(SyncError::Protocol(_))
    ));

    let empty_ids = SyncError::HttpStatus {
        status: 409,
        code: Some(CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED.to_owned()),
        message: "empty".to_owned(),
        body: Some(json!({ "requiredContainerIds": [] })),
        retry_after_ms: None,
    };
    assert!(matches!(
        parse_descendant_rekeys_required(&empty_ids),
        Err(SyncError::Protocol(_))
    ));

    let dir = TempTestDir::new("ctr-share-mismatch");
    let mut db = open_chacha_db(&dir, "client.db", 15);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(125);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let user_targets = BTreeMap::new();
    let group_policies = BTreeMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let mut known_keks = BTreeMap::new();
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(15_000);
    let mut http_noop = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    let mut client = authed_mock_client(&mut http_noop, &clock);
    assert!(matches!(
        share_container(
            &mut db,
            &mut client,
            &crypto,
            &mut rng,
            &mut held,
            "ctr-wrong-id",
            root.writer_projection,
            &ContainerShareRecipient::User {
                target: &bob.target,
                access_level: "read",
            },
            None,
            &ctx,
            &mut known_keks,
        ),
        Err(SyncError::Protocol(msg)) if msg.contains("disagrees with projection leaf")
    ));
}
