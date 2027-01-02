#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_core::canonical::StringMap;

use super::sync_container_query_helpers::{
    build_single_root_doc_projection, encode_container_query_response,
};
use super::sync_container_test_helpers::{
    ContainerCtxBundle, ContainerTestDb, ContainerTestEnv, DynamicMockHttp, UserActor,
    ack_from_mutation_request, alice_bob_root, authed_mock_client, make_mid_leaf_plans,
    make_rekey_plan, make_root_plan, status_resp,
};
use super::sync_document_stale_heal_keyring_helpers::push_stale_heal_bundle;
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::mutations::{
    CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED,
    CODE_DOCUMENT_SYNC_DESCENDANT_REKEYS_REQUIRED, ContainerShareRecipient,
    MAX_STAGED_CARRIED_REKEYS, VerifiedWriterProjection, build_metadata_document_create_plan,
    parse_descendant_rekeys_required, plan_carried_descendant_rekeys, rekey_container,
    share_container,
};
use crate::test_support::{FixedClock, TestRng};

#[test]
fn carried_descendant_rekeys_on_409_and_cap_enforcement() {
    let mut env = ContainerTestDb::new("ctr-carried-rekeys", "client.db", 5, 5_000);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(53);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let bundle = ContainerCtxBundle::alice_only(alice);
    let ctx = bundle.ctx();

    let (mid, leaf) = make_mid_leaf_plans(&mut rng, &root.writer_projection, &ctx);
    assert!(env.known_keks.is_empty());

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
    let mut client = authed_mock_client(&mut http, &env.clock);

    let rotated = rekey_container(
        &mut crate::sync::mutations::SyncLanePorts::new(
            &mut env.db,
            &mut client,
            &crypto,
            &mut rng,
            &mut env.held,
        ),
        crate::sync::mutations::ContainerProjectionWire::from_wire(&root.writer_projection),
        None,
        &ctx,
        &mut env.known_keks,
    )
    .unwrap();
    assert_eq!(rotated.ack.carried_rekeys.len(), 2);
    for cid in ["ctr-root", "ctr-mid", "ctr-leaf"] {
        assert_eq!(
            get_access_manifest_checkpoint(&mut env.db, "container", "org-1", cid)
                .unwrap()
                .unwrap()
                .epoch,
            2
        );
    }

    verify_carried_rekey_guards(
        ContainerTestEnv::new(&mut env.db, &mut rng, &mut env.held, &env.clock),
        &mut client,
        &bundle.alice,
        [
            &root.writer_projection,
            &mid.writer_projection,
            &leaf.writer_projection,
        ],
        &ctx,
        &env.known_keks,
    );
}

fn verify_carried_rekey_guards<H: tearleads_client::ports::HttpPort>(
    env: ContainerTestEnv<'_>,
    client: &mut crate::sync::http::SyncHttpClient<'_, H, FixedClock>,
    alice: &UserActor,
    [root_proj, mid_proj, leaf_proj]: [&Value; 3],
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &StringMap<zeroize::Zeroizing<[u8; 32]>>,
) {
    let (db, rng, held, clock) = env.parts();
    let crypto = &PureRustBulkCrypto;
    // Cap enforcement: MAX_STAGED_CARRIED_REKEYS + 1 -> ContainerCarriedRekeyLimit!
    let primary_plan = make_rekey_plan(rng, root_proj, ctx, known_keks);
    let too_many: Vec<String> = (0..=MAX_STAGED_CARRIED_REKEYS)
        .map(|i| format!("ctr-d-{i}"))
        .collect();
    let cap_err = plan_carried_descendant_rekeys(
        &mut crate::sync::mutations::CarriedRekeyPorts::new(db, client, crypto, rng, held),
        &primary_plan,
        &too_many,
        ctx,
        known_keks,
    )
    .unwrap_err();
    assert!(matches!(cap_err, SyncError::ContainerCarriedRekeyLimit));

    // Unrelated non-descendant & cross-org descendant MUST be refused!
    for (required, organization, message) in [
        ("ctr-unrelated", "org-1", "does not sit below"),
        ("ctr-unseen", "org-other", "organization"),
        // This device has verified it in `org-1`.
        ("ctr-mid", "org-other", "under another organization"),
    ] {
        let served = make_root_plan(rng, organization, required, alice).writer_projection;
        let mut http = DynamicMockHttp::new(move |_| encode_container_query_response(&[&served]));
        let mut mock_client = authed_mock_client(&mut http, clock);
        let refused = plan_carried_descendant_rekeys(
            &mut crate::sync::mutations::CarriedRekeyPorts::new(
                db,
                &mut mock_client,
                crypto,
                rng,
                held,
            ),
            &primary_plan,
            &[required.to_owned()],
            ctx,
            known_keks,
        );
        let reason = match refused {
            Err(SyncError::Protocol(reason)) => reason,
            Err(SyncError::Keying(refusal)) => refusal.message,
            other => panic!("{other:?}"),
        };
        assert!(reason.contains(message), "{required}: {reason}");
    }

    let verified_root = VerifiedWriterProjection::from_test_value(root_proj.clone());
    let verified_mid = VerifiedWriterProjection::from_test_value(mid_proj.clone());
    let verified_leaf = VerifiedWriterProjection::from_test_value(leaf_proj.clone());
    let deep = verified_leaf
        .try_rebased_on(&[verified_root.clone(), verified_mid.clone()])
        .unwrap();
    assert_eq!(deep.path_depth(), 3);
    assert!(
        verified_root
            .try_rebased_on(std::slice::from_ref(&verified_mid))
            .is_none()
    );
}

#[test]
fn descendant_409_parser_and_share_target_mismatch_refused() {
    let doc_code_err = SyncError::http_status(
        409,
        Some(CODE_DOCUMENT_SYNC_DESCENDANT_REKEYS_REQUIRED.to_owned()),
        "doc sync".to_owned(),
        None,
        Some(json!({ "requiredContainerIds": ["ctr-1"] })),
    );
    assert_eq!(
        parse_descendant_rekeys_required(&doc_code_err).unwrap(),
        None
    );

    let missing_ids = SyncError::http_status(
        409,
        Some(CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED.to_owned()),
        "missing".to_owned(),
        None,
        Some(json!({})),
    );
    assert!(matches!(
        parse_descendant_rekeys_required(&missing_ids),
        Err(SyncError::Protocol(_))
    ));

    let empty_ids = SyncError::http_status(
        409,
        Some(CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED.to_owned()),
        "empty".to_owned(),
        None,
        Some(json!({ "requiredContainerIds": [] })),
    );
    assert!(matches!(
        parse_descendant_rekeys_required(&empty_ids),
        Err(SyncError::Protocol(_))
    ));

    let mut env = ContainerTestDb::new("ctr-share-mismatch", "client.db", 15, 15_000);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(125);
    let (alice, bob, root) = alice_bob_root(&mut rng);
    let mut bundle = ContainerCtxBundle::alice_only(alice);
    bundle.user_targets.clear();
    let ctx = bundle.ctx();
    let mut http_noop = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    let mut client = authed_mock_client(&mut http_noop, &env.clock);
    assert!(matches!(
        share_container(
            &mut crate::sync::mutations::SyncLanePorts::new(
                &mut env.db,
                &mut client,
                &crypto,
                &mut rng,
                &mut env.held,
            ),
            "ctr-wrong-id",
            root.writer_projection,
            &ContainerShareRecipient::User {
                target: &bob.target,
                access_level: "read",
            },
            None,
            &ctx,
            &mut env.known_keks,
        ),
        Err(SyncError::Protocol(msg)) if msg.contains("disagrees with projection leaf")
    ));
}

#[test]
fn swapped_link_set_hash_refused_descendant_403_and_share_409_retry() {
    let mut env = ContainerTestDb::new("ctr-r6-guards", "client.db", 16, 16_000);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(131);
    let (alice, bob, root) = alice_bob_root(&mut rng);
    let bundle = ContainerCtxBundle::alice_only(alice);
    let ctx = bundle.ctx();
    let root_v2 = make_rekey_plan(&mut rng, &root.writer_projection, &ctx, &env.known_keks);
    assert_swapped_link_set_manifest_hash_refused(
        &mut rng,
        &env.clock,
        &bundle.alice,
        &root,
        &root_v2,
        &ctx,
    );

    // 2. Carried descendant query Failure preserves HTTP status (403 -> SyncError::HttpStatus).
    let fail_403 = json!({
        "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
        "results": [{
            "containerId": "ctr-mid",
            "failure": { "error": "forbidden", "code": "container_access_denied", "status": 403 },
        }],
    });
    let mut http_403 = DynamicMockHttp::new(move |_| json_resp(200, &fail_403));
    {
        let mut c = authed_mock_client(&mut http_403, &env.clock);
        let err = plan_carried_descendant_rekeys(
            &mut crate::sync::mutations::CarriedRekeyPorts::new(
                &mut env.db,
                &mut c,
                &crypto,
                &mut rng,
                &mut env.held,
            ),
            &root_v2,
            &["ctr-mid".to_owned()],
            &ctx,
            &env.known_keks,
        )
        .unwrap_err();
        assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 403));
    }

    // 3. share_container recovers once from 409 container_ancestor_rekeys_required.
    let mut first_share = true;
    let (refreshed_root, prev_state) = (root.writer_projection.clone(), root.head.state.clone());
    let mut http_share_409 = DynamicMockHttp::new(move |req| {
        if req.url.ends_with("/containers/writer-projections/query") {
            return encode_container_query_response(&[&refreshed_root]);
        }
        if std::mem::take(&mut first_share) {
            return status_resp(
                409,
                &json!({ "code": CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, "error": "stale" }),
            );
        }
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        json_resp(
            200,
            &ack_from_mutation_request(&body, Some(&prev_state), None, None, None),
        )
    });
    let mut c_share = authed_mock_client(&mut http_share_409, &env.clock);
    let share_ack = share_container(
        &mut crate::sync::mutations::SyncLanePorts::new(
            &mut env.db,
            &mut c_share,
            &crypto,
            &mut rng,
            &mut env.held,
        ),
        "ctr-root",
        root.writer_projection,
        &ContainerShareRecipient::User {
            target: &bob.target,
            access_level: "read",
        },
        None,
        &ctx,
        &mut env.known_keks,
    )
    .unwrap();
    assert_eq!(share_ack.head.manifest_epoch, 2);
}

fn assert_swapped_link_set_manifest_hash_refused(
    rng: &mut TestRng,
    clock: &FixedClock,
    alice: &UserActor,
    root: &crate::sync::mutations::ContainerCreatePlan,
    root_v2: &crate::sync::mutations::ContainerRotationPlan,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
) {
    let doc_plan =
        build_metadata_document_create_plan(rng, root, &alice.author, ctx.now_iso).unwrap();
    let mut ckb = doc_plan.request["contentKeyBundle"].clone();
    ckb["documentId"] = json!(doc_plan.document_id);
    let swapped_doc_proj =
        build_single_root_doc_projection(&doc_plan, root_v2, 2, &ckb, &"b".repeat(64));
    assert!(matches!(
        push_stale_heal_bundle(rng, clock, &swapped_doc_proj, ctx, &StringMap::new(), None),
        Err(SyncError::Keying(r)) if r.message.contains("linkSetManifestHash")
    ));
}
