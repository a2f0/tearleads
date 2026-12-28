//! Atomicity and transactional rollback tests for carried descendant rekeys
//! (`POST /containers/:id/move`) and compound principal policy commits
//! (`PUT /organizations/:id/groups/:gid/policy-commit`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpMethod;

use crate::AppWorld;
use crate::app_mutation_tests::{BOB_LAPTOP, send_json_request, send_post_json};
use crate::app_scenario_fixture::LAPTOP;
use crate::error::SimError;
use crate::rng::SimClock;
use crate::server_http::SimHttpPort;

fn setup_alpha_beta_with_bob(seed: u64) -> Result<(AppWorld, String, String), SimError> {
    let mut world = AppWorld::new(seed, &[LAPTOP])?;
    let root_id = world.root_folder_id()?;
    let _bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;
    let alpha = world.device(LAPTOP)?.create_folder(&root_id, "Alpha")?;
    let beta = world.device(LAPTOP)?.create_folder(&root_id, "Beta")?;
    world.settle()?;
    Ok((world, alpha, beta))
}

#[test]
fn atomic_rollback_on_stale_carried_rekey_and_policy_conflict() -> Result<(), SimError> {
    let (mut world, alpha, beta) = setup_alpha_beta_with_bob(0xB100_0006)?;
    let nested_a = world.device(LAPTOP)?.create_folder(&alpha, "NestedA")?;
    let nested_b = world.device(LAPTOP)?.create_folder(&alpha, "NestedB")?;
    world.settle()?;

    // Capture a genuine engine-signed POST /move carrying real signed `containerRekeys`
    // for BOTH `nested_a` and `nested_b`.
    world.device(LAPTOP)?.hold_http_matching("/move");
    world.device(LAPTOP)?.move_folder(&alpha, &beta)?;
    wait_for_held_move(&mut world)?;
    assert_eq!(world.device(LAPTOP)?.release_held_http(), 1);
    wait_for_held_move(&mut world)?;
    let held_move = world
        .device(LAPTOP)?
        .held_http_bodies()
        .into_iter()
        .next()
        .expect("held retry move body");
    let carried = held_move["containerRekeys"]
        .as_array()
        .expect("carried descendant rekeys");
    assert_eq!(carried.len(), 2);
    let rekey_a = carried
        .iter()
        .find(|r| r.pointer("/event/objectId").and_then(Value::as_str) == Some(nested_a.as_str()))
        .expect("carried rekey for nested_a")
        .clone();
    let rekey_b = carried
        .iter()
        .find(|r| r.pointer("/event/objectId").and_then(Value::as_str) == Some(nested_b.as_str()))
        .expect("carried rekey for nested_b")
        .clone();

    // 1. Stale carried rekey on `nested_b` must roll back BOTH `alpha` and `nested_a`.
    let alpha_before = container_snapshot(&world, &alpha)?;
    let nested_a_before = container_snapshot(&world, &nested_a)?;
    world
        .server()?
        .containers
        .get_mut(&nested_b)
        .unwrap()
        .manifest_hash = "0".repeat(64);
    let fail_mark = world.mark_requests()?;
    world.device(LAPTOP)?.clear_http_holds();
    assert_eq!(world.device(LAPTOP)?.release_held_http(), 1);
    let fail_reqs = world.server()?.requests.since(fail_mark, LAPTOP);
    assert!(fail_reqs.iter().any(|r| {
        r.route == "POST /containers/:containerId/move"
            && matches!(r.outcome, crate::SimRequestOutcome::Answered(409))
    }));
    assert_eq!(container_snapshot(&world, &alpha)?, alpha_before);
    assert_eq!(container_snapshot(&world, &nested_a)?, nested_a_before);

    // 2. Policy commit: test non-admin 403, real stale v2 replay 409, and real valid v3
    //    commit with [valid rekey_a, stale rekey_b] rolling back BOTH `nested_a` and policy heads.
    assert_policy_commit_auth_and_atomicity(
        &mut world,
        &nested_a,
        &nested_a_before,
        &rekey_a,
        &rekey_b,
    )
}

fn assert_policy_commit_auth_and_atomicity(
    world: &mut AppWorld,
    nested_a: &str,
    nested_a_before: &(String, Option<String>, String),
    rekey_a: &Value,
    rekey_b: &Value,
) -> Result<(), SimError> {
    let org_id = world.device(LAPTOP)?.user.organization_id.clone();
    let (member_gid, stale_group_req, stale_org_req, member_len_before, org_len_before) = {
        let srv = world.server()?;
        let rm = &srv.org_read_models[&org_id];
        (
            rm.current_members().unwrap().head.principal_id.clone(),
            rm.current_members().unwrap().to_request_json(),
            rm.current_org().unwrap().to_request_json(),
            rm.member_versions.len(),
            rm.org_versions.len(),
        )
    };
    let (valid_v3_group, valid_v3_org) = world.draft_add_member_policy_commit()?;
    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let bob_tok = world.device(BOB_LAPTOP)?.initial_session_token().to_owned();
    let mut http = SimHttpPort::new(
        "probe".to_owned(),
        std::sync::Arc::clone(&world.server),
        SimClock::new_root(300),
    );
    let commit_path = format!("/organizations/{org_id}/groups/{member_gid}/policy-commit");
    let put_commit = |http: &mut SimHttpPort,
                      bearer: &str,
                      mut group_pol: Value,
                      org_pol: Value,
                      muts: Value| {
        if let Some(obj) = group_pol.as_object_mut()
            && !muts.is_null()
        {
            obj.insert("containerMutations".to_owned(), muts);
        }
        send_json_request(
            http,
            HttpMethod::Put,
            &commit_path,
            bearer,
            Some(&json!({ "groupPolicy": group_pol, "organizationPolicy": org_pol })),
        )
    };

    // 2a. Non-admin Bob is rejected with 403.
    assert_eq!(
        send_json_request(
            &mut http,
            HttpMethod::Put,
            &commit_path,
            &bob_tok,
            Some(&json!({})),
        )
        .0,
        403
    );

    // 2b. Replaying already-committed signed v2 policy + valid rekey_a -> 409 principal_policy_conflict,
    //     leaving `nested_a` untouched.
    let (st_stale, resp_stale) = put_commit(
        &mut http,
        &alice_tok,
        stale_group_req,
        stale_org_req,
        json!([rekey_a]),
    );
    assert_eq!(st_stale, 409);
    assert_eq!(resp_stale["code"], "principal_policy_conflict");
    assert_eq!(container_snapshot(world, nested_a)?, *nested_a_before);

    // 2c. Valid signed v3 policy + [valid rekey_a, stale rekey_b]: `rekey_a` executes first,
    //     then `rekey_b` fails with 409 -> MUST roll back `nested_a` AND keep policy versions unchanged.
    let (st_v3, resp_v3) = put_commit(
        &mut http,
        &alice_tok,
        valid_v3_group,
        valid_v3_org,
        json!([rekey_a, rekey_b]),
    );
    assert_eq!(st_v3, 409);
    assert_eq!(resp_v3["code"], "container_mutation_state_stale");
    assert_eq!(container_snapshot(world, nested_a)?, *nested_a_before);
    {
        let srv = world.server()?;
        let rm = &srv.org_read_models[&org_id];
        assert_eq!(rm.member_versions.len(), member_len_before);
        assert_eq!(rm.org_versions.len(), org_len_before);
    }
    Ok(())
}

fn wait_for_held_move(world: &mut AppWorld) -> Result<(), SimError> {
    for _ in 0..32 {
        if world.device(LAPTOP)?.held_http_count() > 0 || !world.deliver_one_step(LAPTOP)? {
            break;
        }
    }
    assert_eq!(world.device(LAPTOP)?.held_http_count(), 1);
    Ok(())
}

fn container_snapshot(
    world: &AppWorld,
    cid: &str,
) -> Result<(String, Option<String>, String), SimError> {
    let srv = world.server()?;
    let c = &srv.containers[cid];
    Ok((
        c.manifest_hash.clone(),
        c.parent_id.clone(),
        c.key_epoch_id.clone(),
    ))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn assert_parentless_and_wrong_org_rejected(
    world: &mut AppWorld,
    http: &mut SimHttpPort,
    bob_author: &tearleads_engine::sync::mutations::ContainerMutationAuthor,
    bob_tok: &str,
    root_id: &str,
    root_hash: &str,
    doc_body: &Value,
) -> Result<(), SimError> {
    use tearleads_engine::sync::mutations::{AccessEventSignInput, sign_access_event};

    let bob_personal_org = world.device(BOB_LAPTOP)?.user.organization_id.clone();
    let mut sign_and_post =
        |path: &str,
         kind: &str,
         obj_id: &str,
         ev_type: &str,
         prev: Option<&str>,
         deps: &[String],
         body: &Value,
         ev_id: &str,
         author: &tearleads_engine::sync::mutations::ContainerMutationAuthor,
         wrap: &dyn Fn(Value) -> Value| {
            let signed = sign_access_event(
                &mut world.rng,
                &AccessEventSignInput {
                    object_kind: kind,
                    object_id: obj_id,
                    organization_id: &author.organization_id,
                    event_type: ev_type,
                    previous_manifest_hash: prev,
                    dependency_manifest_hashes: deps,
                    body,
                    event_id: ev_id,
                    signed_at: "2026-04-01T00:06:00.000Z",
                },
                author,
            )
            .unwrap();
            send_post_json(http, path, bob_tok, &wrap(signed.event)).0
        };

    // 5. Parentless container.create (non-metadata root) -> 400 invalid_request.
    let parentless_body = json!({
        "containerKeyEpochId": "ep-1",
        "containerKeyPublicKey": "pk",
        "directGrants": [],
        "eventType": "container.create",
        "metadataDocumentId": "00000000-0000-4000-8000-000000000097",
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": [],
        "systemSlot": Value::Null,
    });
    assert_eq!(
        sign_and_post(
            "/containers/with-metadata-document",
            "container",
            "00000000-0000-4000-8000-000000000096",
            "container.create",
            None,
            &[],
            &parentless_body,
            "00000000-0000-4000-8000-000000000095",
            bob_author,
            &|ev| json!({
                "container": { "body": parentless_body, "event": ev },
                "metadataDocument": {},
            }),
        ),
        400
    );

    // 6. Wrong organizationId in signed document.link targeting Alice's container -> 409.
    let mut wrong_org_author = bob_author.clone();
    wrong_org_author.organization_id = bob_personal_org;
    assert_eq!(
        sign_and_post(
            "/documents",
            "document",
            "00000000-0000-4000-8000-000000000094",
            "document.link",
            None,
            &[root_hash.to_owned()],
            doc_body,
            "00000000-0000-4000-8000-000000000093",
            &wrong_org_author,
            &|ev| json!({ "body": doc_body, "event": ev }),
        ),
        409
    );

    // 7. Wrong organizationId in signed container.rekey targeting Alice's container -> 409.
    let rekey_body = json!({
        "eventType": "container.rekey",
        "containerKeyEpochId": "ep-bad",
        "containerKeyPublicKey": "pk",
    });
    assert_eq!(
        sign_and_post(
            &format!("/containers/{root_id}/rekey"),
            "container",
            root_id,
            "container.rekey",
            Some(root_hash),
            &[],
            &rekey_body,
            "00000000-0000-4000-8000-000000000092",
            &wrong_org_author,
            &|ev| json!({ "body": rekey_body, "event": ev }),
        ),
        409
    );
    Ok(())
}

#[test]
fn unlink_without_content_key_rotation_is_rejected() -> Result<(), SimError> {
    let (mut world, alpha, beta) = setup_alpha_beta_with_bob(0xB100_0009)?;
    let note_local = world
        .device(LAPTOP)?
        .create_note(&alpha, "Unlink Guard\nbody")?;
    world.settle()?;
    let doc_id = world
        .device(LAPTOP)?
        .server_document_id(&note_local)?
        .expect("note created");

    world.device(LAPTOP)?.hold_http_matching("/unlink");
    world
        .device(LAPTOP)?
        .move_document(&note_local, &alpha, &beta)?;
    wait_for_held_move(&mut world)?;
    let held_unlink = world
        .device(LAPTOP)?
        .held_http_bodies()
        .into_iter()
        .next()
        .expect("held /unlink body");
    let pre_epoch = world.server()?.documents[&doc_id].content_key_epoch;
    assert_eq!(
        world.server()?.documents[&doc_id]
            .linked_container_ids
            .len(),
        2
    );

    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let mut http = SimHttpPort::new(
        "probe".to_owned(),
        std::sync::Arc::clone(&world.server),
        SimClock::new_root(500),
    );
    let unlink_path = format!("/documents/{doc_id}/unlink");

    // 1. Unlink carrying the old contentKeyEpoch (no rotation) -> 409, state unchanged.
    let mut no_rotate = held_unlink.clone();
    no_rotate["contentKeyBundle"]["contentKeyEpoch"] = json!(pre_epoch);
    assert_eq!(
        send_post_json(&mut http, &unlink_path, &alice_tok, &no_rotate).0,
        409
    );
    assert_eq!(
        world.server()?.documents[&doc_id].content_key_epoch,
        pre_epoch
    );
    assert_eq!(
        world.server()?.documents[&doc_id]
            .linked_container_ids
            .len(),
        2
    );

    // 2. Unlink skipping an epoch (pre_epoch + 2) -> 400 document_sync_content_key_epoch_ahead.
    let mut skipped = held_unlink.clone();
    skipped["contentKeyBundle"]["contentKeyEpoch"] = json!(pre_epoch + 2);
    let (st_skip, resp_skip) = send_post_json(&mut http, &unlink_path, &alice_tok, &skipped);
    assert_eq!(st_skip, 400);
    assert_eq!(resp_skip["code"], "document_sync_content_key_epoch_ahead");

    // 3. Valid rotated unlink succeeds with full DocumentLinkSetMutationResponseSchema fields.
    let (st_ok, resp_ok) = send_post_json(&mut http, &unlink_path, &alice_tok, &held_unlink);
    assert_eq!(st_ok, 200);
    assert_eq!(resp_ok["id"], doc_id);
    assert_eq!(resp_ok["contentKeyEpoch"], pre_epoch + 1);
    assert!(
        resp_ok["bundleDigest"]
            .as_str()
            .is_some_and(|s| s.len() == 64)
    );
    assert!(
        resp_ok["targetHash"]
            .as_str()
            .is_some_and(|s| s.len() == 64)
    );
    assert_eq!(
        world.server()?.documents[&doc_id].linked_container_ids,
        vec![beta.clone()]
    );
    let bob_tok = world.device(BOB_LAPTOP)?.initial_session_token().to_owned();
    assert_dek_log_scoping(&mut http, &alice_tok, &bob_tok, &doc_id, &alpha, &beta);
    Ok(())
}

fn assert_dek_log_scoping(
    http: &mut SimHttpPort,
    alice_tok: &str,
    bob_tok: &str,
    doc_id: &str,
    unlinked_cid: &str,
    linked_cid: &str,
) {
    let dek_path = format!("/documents/{doc_id}/dek-log");
    assert_eq!(
        send_json_request(
            http,
            HttpMethod::Get,
            "/documents/missing-id/dek-log",
            alice_tok,
            None
        )
        .0,
        404
    );
    assert_eq!(
        send_json_request(http, HttpMethod::Get, &dek_path, bob_tok, None).0,
        403
    );
    let (st, log) = send_json_request(
        http,
        HttpMethod::Get,
        &format!("{dek_path}?keyringForEpoch=2"),
        alice_tok,
        None,
    );
    assert_eq!(st, 200);
    assert_eq!(log["documentId"], doc_id);
    assert_eq!(log["hasMore"], false);
    let epochs = log["epochs"].as_array().expect("dek-log epochs");
    assert_eq!(epochs.len(), 2);
    assert!(epochs[0]["sealedKeyring"].is_null());
    assert!(epochs[1]["sealedKeyring"].is_object());
    for ep in epochs {
        for target in ep["targets"].as_array().expect("targets array") {
            assert_ne!(target["containerId"], unlinked_cid);
            assert_eq!(target["containerId"], linked_cid);
        }
    }
    let (st_after, after_log) = send_json_request(
        http,
        HttpMethod::Get,
        &format!("{dek_path}?afterKeyEpoch=1"),
        alice_tok,
        None,
    );
    assert_eq!(st_after, 200);
    assert_eq!(after_log["epochs"].as_array().unwrap().len(), 1);
    assert_eq!(after_log["epochs"][0]["contentKeyEpoch"], 2);
}
