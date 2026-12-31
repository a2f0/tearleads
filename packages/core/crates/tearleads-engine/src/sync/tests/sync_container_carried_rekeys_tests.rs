#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_core::canonical::StringMap;

use super::sync_container_query_helpers::encode_container_query_response;
use super::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use super::sync_document_stale_heal_keyring_helpers::push_stale_heal_bundle;
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::mutations::{
    CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED,
    CODE_DOCUMENT_SYNC_DESCENDANT_REKEYS_REQUIRED, ChildContainerCreateInput,
    ContainerRotationPlanInput, ContainerShareRecipient, MAX_STAGED_CARRIED_REKEYS,
    VerifiedWriterProjection, build_child_container_create_plan, build_container_rekey_plan,
    build_metadata_document_create_plan, parse_descendant_rekeys_required,
    plan_carried_descendant_rekeys, rekey_container, share_container,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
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
        &mut crate::sync::mutations::SyncLanePorts::new(
            &mut db,
            &mut client,
            &crypto,
            &mut rng,
            &mut held,
        ),
        crate::sync::mutations::ContainerProjectionWire::from_wire(&root.writer_projection),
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
        &mut db,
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
    let empty_keks = StringMap::new();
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
            checkpoints: &RecipientCheckpoints::none(),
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
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    (mid, leaf)
}

#[allow(clippy::too_many_arguments)]
fn verify_carried_rekey_guards<H: tearleads_client::ports::HttpPort>(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    client: &mut crate::sync::http::SyncHttpClient<'_, H, FixedClock>,
    rng: &mut TestRng,
    held: &mut HeldProjectionCitations,
    clock: &FixedClock,
    alice: &UserActor,
    root_proj: &Value,
    mid_proj: &Value,
    leaf_proj: &Value,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &StringMap<zeroize::Zeroizing<[u8; 32]>>,
) {
    let crypto = &PureRustBulkCrypto;
    // Cap enforcement: MAX_STAGED_CARRIED_REKEYS + 1 -> ContainerCarriedRekeyLimit!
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
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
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

    let dir = TempTestDir::new("ctr-share-mismatch");
    let mut db = open_chacha_db(&dir, "client.db", 15);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(125);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::new();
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
    let clock = FixedClock(15_000);
    let mut http_noop = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    let mut client = authed_mock_client(&mut http_noop, &clock);
    assert!(matches!(
        share_container(
            &mut crate::sync::mutations::SyncLanePorts::new(
                &mut db,
                &mut client,
                &crypto,
                &mut rng,
                &mut held,
            ),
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

#[test]
fn swapped_link_set_hash_refused_descendant_403_and_share_409_retry() {
    let dir = TempTestDir::new("ctr-r6-guards");
    let mut db = open_chacha_db(&dir, "client.db", 16);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(131);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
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
    let mut known_keks = StringMap::new();
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(16_000);
    let root_v2 = build_container_rekey_plan(
        &crypto,
        &mut rng,
        &ContainerRotationPlanInput {
            projection: &root.writer_projection,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: &caller_keys,
            user_targets: &user_targets,
            group_policies: &group_policies,
            known_keks: &known_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    assert_swapped_link_set_manifest_hash_refused(&mut rng, &clock, &alice, &root, &root_v2, &ctx);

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
        let mut c = authed_mock_client(&mut http_403, &clock);
        let err = plan_carried_descendant_rekeys(
            &mut crate::sync::mutations::CarriedRekeyPorts::new(
                &mut db, &mut c, &crypto, &mut rng, &mut held,
            ),
            &root_v2,
            &["ctr-mid".to_owned()],
            &ctx,
            &known_keks,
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
    let mut c_share = authed_mock_client(&mut http_share_409, &clock);
    let share_ack = share_container(
        &mut crate::sync::mutations::SyncLanePorts::new(
            &mut db,
            &mut c_share,
            &crypto,
            &mut rng,
            &mut held,
        ),
        "ctr-root",
        root.writer_projection,
        &ContainerShareRecipient::User {
            target: &bob.target,
            access_level: "read",
        },
        None,
        &ctx,
        &mut known_keks,
    )
    .unwrap();
    assert_eq!(share_ack.manifest_epoch, 2);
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
    let targets = json!([{
        "containerId": "ctr-root",
        "containerManifestHash": root_v2.head.manifest_hash,
        "containerKeyEpochId": root_v2.container_key_epoch_id,
        "containerKeyEpoch": 2,
    }]);
    let th = compute_document_content_key_target_hash(&targets).unwrap();
    let mut ckb = doc_plan.request["contentKeyBundle"].clone();
    ckb["documentId"] = json!(doc_plan.document_id);
    let swapped_doc_proj = json!({
        "documentId": doc_plan.document_id,
        "documentManifest": doc_plan.manifest_bundle,
        "authorizingContainerPaths": [root_v2.writer_projection],
        "linkedContainerPublicPaths": [],
        "contentKeyBundle": ckb,
        "documentKekTargets": {
            "linkSetManifestHash": "b".repeat(64),
            "documentKeyTargetHash": th,
            "targets": targets,
        },
    });
    assert!(matches!(
        push_stale_heal_bundle(rng, clock, &swapped_doc_proj, ctx, &StringMap::new(), None),
        Err(SyncError::Keying(r)) if r.message.contains("linkSetManifestHash")
    ));
}
