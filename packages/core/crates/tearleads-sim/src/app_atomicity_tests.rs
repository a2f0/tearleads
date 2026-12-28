//! Atomicity and transactional rollback tests for carried descendant rekeys
//! (`POST /containers/:id/move`) and compound principal policy commits
//! (`PUT /organizations/:id/groups/:gid/policy-commit`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpMethod;

use crate::AppWorld;
use crate::app_mutation_tests::{BOB_LAPTOP, send_json_request};
use crate::app_scenario_fixture::LAPTOP;
use crate::error::SimError;
use crate::rng::SimClock;
use crate::server_http::SimHttpPort;

#[test]
fn atomic_rollback_on_stale_carried_rekey_and_policy_conflict() -> Result<(), SimError> {
    let mut world = AppWorld::new(0xB100_0006, &[LAPTOP])?;
    let root_id = world.root_folder_id()?;
    let _bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;

    let alpha = world.device(LAPTOP)?.create_folder(&root_id, "Alpha")?;
    let beta = world.device(LAPTOP)?.create_folder(&root_id, "Beta")?;
    world.settle()?;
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
