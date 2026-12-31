#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingRefusalKind;
use tearleads_core::verification::KeyingVerificationCode;

use super::sync_container_query_helpers::{
    encode_container_query_response, share_container_at, sign_document_link_manifest,
};
use super::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, ack_from_mutation_request, authed_mock_client,
    make_ctx, make_root_plan, next_state_fields_for_event, signer_keys_for, status_resp,
};
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::mutations::stale_levels::StaleLevels;
use crate::sync::mutations::{
    ChildContainerCreateInput, ContainerRotationPlanInput, ContainerShareRecipient,
    build_child_container_create_plan, build_container_rekey_plan,
    build_metadata_document_create_plan, derive_container_manifest_from_state,
    projection_with_current_ancestors, rebase_container_writer_projection, share_container,
    verify_document_writer_projection,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[test]
fn multi_level_parent_first_ancestor_repair_and_inaccessible_refusal() {
    let dir = TempTestDir::new("ctr-ancestor-repair");
    let mut db = open_chacha_db(&dir, "client.db", 4);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(41);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);

    let caller_keys = alice.caller_keys();
    let mut user_targets = StringMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    user_targets.insert("bob".to_owned(), bob.target.clone());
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
    let clock = FixedClock(4_000);

    let (mid_stale, leaf_stale, leaf_with_direct) =
        build_stale_three_level_tree(&mut rng, (&alice, &bob), &root, &ctx);
    assert!(known_keks.is_empty());

    let state = RefCell::new((mid_stale, leaf_stale.clone(), Vec::<String>::new()));
    let mut http = DynamicMockHttp::new(|req| handle_repair_http(&state, req));
    let share_ack = {
        let mut client = authed_mock_client(&mut http, &clock);
        let mut lane = crate::sync::mutations::SyncLanePorts::new(
            &mut db,
            &mut client,
            &crypto,
            &mut rng,
            &mut held,
        );
        share_container(
            &mut lane,
            "ctr-leaf",
            leaf_stale.clone(),
            &ContainerShareRecipient::User {
                target: &bob.target,
                access_level: "read",
            },
            None,
            &ctx,
            &mut known_keks,
        )
        .unwrap()
    };
    assert_eq!(share_ack.container_id, "ctr-leaf");
    assert_eq!(
        state.borrow().2,
        ["rekey:ctr-mid", "rekey:ctr-leaf", "share:ctr-leaf"]
    );

    verify_inaccessible_ancestor_refusal_and_fallback(
        &mut open_chacha_db(&dir, "bob.db", 3),
        &mut rng,
        &mut held,
        &clock,
        &bob,
        &user_targets,
        &group_policies,
        &signer_keys,
        (leaf_stale, leaf_with_direct),
    );
}

fn handle_repair_http(
    state: &RefCell<(Value, Value, Vec<String>)>,
    req: &tearleads_client::ports::HttpRequest,
) -> tearleads_client::ports::HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let mut st = state.borrow_mut();
    if req.url.ends_with("/containers/writer-projections/query") {
        let cid = body["containerIds"][0].as_str().unwrap();
        let proj = if cid == "ctr-mid" { &st.0 } else { &st.1 };
        return encode_container_query_response(&[proj]);
    }
    if req.url.ends_with("/containers/ctr-mid/rekey") {
        st.2.push("rekey:ctr-mid".to_owned());
        let prev_state = st.0["path"].as_array().unwrap().last().unwrap()["state"].clone();
        let ack = ack_from_mutation_request(&body, Some(&prev_state), None, Some("ctr-root"), None);
        let next_mid = build_updated_proj_from_req(&st.0, &body, &ack);
        st.1 = rebase_container_writer_projection(&st.1, &next_mid).unwrap();
        st.0 = next_mid;
        return json_resp(200, &ack);
    }
    if req.url.ends_with("/containers/ctr-leaf/rekey") {
        st.2.push("rekey:ctr-leaf".to_owned());
        let prev_state = st.1["path"].as_array().unwrap().last().unwrap()["state"].clone();
        let ack = ack_from_mutation_request(&body, Some(&prev_state), None, Some("ctr-mid"), None);
        st.1 = build_updated_proj_from_req(&st.1, &body, &ack);
        return json_resp(200, &ack);
    }
    if req.url.ends_with("/containers/ctr-leaf/share") {
        st.2.push("share:ctr-leaf".to_owned());
        let prev_state = st.1["path"].as_array().unwrap().last().unwrap()["state"].clone();
        let prev_kr = st.1["containerKeks"].as_array().unwrap().last().unwrap()["keyring"].clone();
        let ack = ack_from_mutation_request(
            &body,
            Some(&prev_state),
            (!prev_kr.is_null()).then_some(&prev_kr),
            Some("ctr-mid"),
            None,
        );
        return json_resp(200, &ack);
    }
    panic!("unexpected request {}", req.url);
}

fn build_stale_three_level_tree(
    rng: &mut TestRng,
    (alice, bob): (&UserActor, &UserActor),
    root: &crate::sync::mutations::ContainerCreatePlan,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
) -> (Value, Value, Value) {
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
    let (leaf_with_direct, _) = share_container_at(
        &mut SplitMixRng(0xB0B),
        &leaf.writer_projection,
        alice,
        bob,
        "admin",
        ctx.now_iso,
    );
    let root_v2 = build_container_rekey_plan(
        crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: &root.writer_projection,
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
    .unwrap();
    let mid_stale =
        rebase_container_writer_projection(&mid.writer_projection, &root_v2.writer_projection)
            .unwrap();
    let leaf_stale =
        rebase_container_writer_projection(&leaf.writer_projection, &root_v2.writer_projection)
            .unwrap();
    for folder in [&mid_stale, &leaf_stale] {
        let stale = StaleLevels::compared_with(
            crate::sync::mutations::ContainerProjectionWire::from_wire(folder),
            ctx.group_policies,
        )
        .unwrap();
        assert_eq!(stale.container_ids, ["ctr-mid"]);
    }
    let leaf_with_direct =
        rebase_container_writer_projection(&leaf_with_direct, &root_v2.writer_projection).unwrap();
    (mid_stale, leaf_stale, leaf_with_direct)
}

#[allow(clippy::too_many_arguments)]
fn verify_inaccessible_ancestor_refusal_and_fallback(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
    held: &mut HeldProjectionCitations,
    clock: &FixedClock,
    bob: &UserActor,
    user_targets: &StringMap<crate::sync::mutations::UserEncryptionTarget>,
    group_policies: &StringMap<crate::sync::mutations::GroupPrincipalPolicyRef>,
    signer_keys: &crate::sync::WriterKeyMap,
    (leaf_stale, leaf_with_direct): (Value, Value),
) {
    let crypto = &PureRustBulkCrypto;
    crate::test_support::seed_founder(db, "org-1", "alice");
    // Inaccessible stale ancestor refusal: Bob cannot access/rekey ctr-mid -> ContainerKekRepairInaccessible!
    let bob_keys = bob.caller_keys();
    let bob_ctx = make_ctx(bob, &bob_keys, user_targets, group_policies, signer_keys);
    let mut bob_held_keks = StringMap::new();
    let mut http_403 = DynamicMockHttp::new(|_| {
        status_resp(
            403,
            &json!({ "code": "forbidden", "error": "no access to ancestor" }),
        )
    });
    let mut c403 = authed_mock_client(&mut http_403, clock);
    let mut lane_ports =
        crate::sync::mutations::SyncLanePorts::new(db, &mut c403, crypto, rng, held);
    let err = projection_with_current_ancestors(
        &mut lane_ports,
        "ctr-leaf",
        leaf_stale,
        &bob_ctx,
        &mut bob_held_keks,
    )
    .unwrap_err();
    assert!(matches!(
        err,
        SyncError::ContainerKekRepairInaccessible { container_id } if container_id == "ctr-mid"
    ));

    // A folder with a direct grant of its own may get another one: the server decides.
    let fallback_proj = projection_with_current_ancestors(
        &mut lane_ports,
        "ctr-leaf",
        leaf_with_direct,
        &bob_ctx,
        &mut bob_held_keks,
    )
    .unwrap();
    assert_eq!(fallback_proj["containerId"], "ctr-leaf");
}

/// `prev_proj` after the rekey `req` of its folder, which was answered with `ack`.
pub(crate) fn build_updated_proj_from_req(prev_proj: &Value, req: &Value, ack: &Value) -> Value {
    let prev_path = prev_proj["path"].as_array().unwrap();
    let prev_keks = prev_proj["containerKeks"].as_array().unwrap();
    let prev_leaf = prev_path.last().unwrap();
    let prev_state = &prev_leaf["state"];
    let prev_kek = prev_keks.last().unwrap();
    let (ev, body) = (&req["event"], &req["body"]);
    let (grants, principals, users, parent_id, parent_hash, _) =
        next_state_fields_for_event(body, Some(prev_state));
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1,
        "containerId": prev_state["containerId"],
        "organizationId": prev_state["organizationId"],
        "epoch": ack["manifestHead"]["epoch"],
        "previousManifestHash": prev_leaf["manifestHash"],
        "eventHash": ack["eventHash"],
        "parentContainerId": parent_id,
        "parentManifestHash": parent_hash,
        "metadataDocumentId": prev_state["metadataDocumentId"],
        "systemSlot": prev_state["systemSlot"],
        "containerKeyEpochId": body["containerKeyEpochId"],
        "containerKeyPublicKey": body["containerKeyPublicKey"],
        "directGrants": grants,
        "referencedPrincipalHeads": principals,
        "referencedUserDeviceHeads": users,
    }))
    .unwrap();
    let next_leaf = json!({
        "event": { "body": body, "event": ev, "eventHash": ack["eventHash"] },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let mut hist = vec![prev_leaf.clone()];
    hist.extend(
        prev_kek["containerManifestHistory"]
            .as_array()
            .unwrap()
            .iter()
            .cloned(),
    );
    // A share keeps the key, and so its keyring.
    let keyring = [&req["keyring"], &prev_kek["keyring"]];
    let keyring = keyring.into_iter().find(|it| !it.is_null());
    let next_kek = json!({
        "containerId": prev_state["containerId"],
        "accessManifestHash": derived.manifest_hash,
        "containerKeyEpoch": ack["containerKek"]["containerKeyEpoch"],
        "containerKeyEpochId": ack["containerKek"]["containerKeyEpochId"],
        "containerManifestHistory": hist,
        "keyEpoch": req["keyEpoch"],
        "keyEpochHash": ack["containerKek"]["keyEpochHash"],
        "keyring": keyring,
        "keyTargetHash": ack["containerKek"]["keyTargetHash"],
        "parentContainerKeyEpochId": ack["containerKek"]["parentContainerKeyEpochId"],
        "recipientTargets": Value::Null,
        "wraps": req["wraps"],
    });
    let mut out = prev_proj.clone();
    let mut next_path = prev_path[..prev_path.len() - 1].to_vec();
    next_path.push(next_leaf);
    let mut next_keks = prev_keks[..prev_keks.len() - 1].to_vec();
    next_keks.push(next_kek);
    out["path"] = Value::Array(next_path);
    out["containerKeks"] = Value::Array(next_keks);
    out
}

#[test]
fn trusted_non_writer_document_link_refused() {
    let mut key_rng = TestRng(137);
    let mut rng = SplitMixRng(0xBAD0_0000_0000_0007);
    let alice = UserActor::new(&mut key_rng, "org-1", "alice", "dev-a");
    let bob = UserActor::new(&mut key_rng, "org-1", "bob", "dev-b");
    let root = make_root_plan(&mut key_rng, "org-1", "ctr-root", &alice);
    let other = make_root_plan(&mut key_rng, "org-1", "ctr-other", &bob);
    let signer_keys = signer_keys_for(&[&alice, &bob]);
    let now = "2026-04-01T00:00:00.000Z";

    // Alice owns ctr-root but has NO grant on Bob's ctr-other, yet signs a structurally
    // valid `document.link` linking the document into Bob's ctr-other.
    let doc_plan =
        build_metadata_document_create_plan(&mut rng, &root, &alice.author, now).unwrap();
    let (forged_doc_v2, forged_mh) = sign_document_link_manifest(
        &mut rng,
        &doc_plan,
        &root.head.manifest_hash,
        "ctr-other",
        &other.head.manifest_hash,
        &alice,
        now,
    );
    let mut ckb = doc_plan.request["contentKeyBundle"].clone();
    ckb["documentId"] = json!(doc_plan.document_id);
    let forged_proj = json!({
        "documentId": doc_plan.document_id,
        "documentManifest": forged_doc_v2,
        "documentManifestHistory": [doc_plan.manifest_bundle],
        "authorizingContainerPaths": [root.writer_projection],
        "linkedContainerPublicPaths": [{
            "containerId": "ctr-other", "containerKeyEpoch": 1,
            "path": other.writer_projection["path"],
        }],
        "contentKeyBundle": ckb,
        "documentKekTargets": {
            "linkSetManifestHash": forged_mh, "documentKeyTargetHash": "a".repeat(64),
            "targets": [],
        },
    });
    let err = verify_document_writer_projection(
        crate::sync::mutations::projection_verify::DocumentProjectionWire::from_wire(&forged_proj),
        &signer_keys,
        &StringMap::new(),
    )
    .unwrap_err();
    assert!(
        matches!(
            &err,
            SyncError::Keying(r)
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Unauthorized)
        ),
        "expected Keying(Unauthorized) for non-writer document.link, got {err:?}"
    );
}
