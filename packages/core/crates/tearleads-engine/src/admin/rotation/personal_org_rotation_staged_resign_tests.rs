//! Integration test exercising real `resign_stale_personal_entries` inside
//! `PersonalPolicyStageDriver` for a stale staged parent cascading into its
//! nested child container.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use super::fixture::{
    Asked, Planning, StageTrace, Submitted, TEST_ORG_ID, TEST_USER_ID, carry_folder, submit_staged,
};
use crate::admin::personal_org_rotation::{
    OrgRotationContext, PersonalOrgRotationOutcome, rotate_personal_org_after_device_removal,
};
use crate::admin::personal_org_rotation_acks::VerifiedRotationProjection;
use crate::admin::personal_org_rotation_remat::RekeyPlanState;
use crate::admin::policy_types::PrincipalGrantEntry;
use crate::admin::tests::admin_personal_org_rotation_fixtures::{
    NOW_ISO, NOW_MS, ORG_ID, StatefulPersonalOrgHttp, container_owner,
};
use crate::admin::tests::admin_personal_org_rotation_tests::{
    admin_client, build_user_keys_map, setup_with_admin_grants,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::ids::OrganizationId;
use crate::sync::mutations::carried_rekey_stages_policy::PlannedContainerMutation;
use crate::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED, CODE_CARRIED_REKEY_STAGE_NOT_FOUND,
    CODE_CARRIED_REKEY_STAGE_STALE, CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH,
    ContainerRotationPlan, ContainerRotationPlanInput, ContainerShareRecipient,
    MAX_ROTATION_CONTAINER_REKEYS, SyncLanePorts, build_container_rekey_plan,
    rebase_container_writer_projection,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, make_root_plan, status_resp};
use crate::test_support::{FixedClock, TestRng};

/// The plans of a root, a parent in it and a child in that one, and the parent and the child
/// that the server holds.
struct Folders {
    plan_state: RekeyPlanState,
    parent: Value,
    child: Value,
    /// The parent after somebody else gave it a new key, and the child below it.
    advanced_parent: ContainerRotationPlan,
    advanced_child: Value,
}

fn plan_folders(
    Planning {
        actor_rng,
        rng,
        alice,
        ctx,
    }: Planning<'_>,
) -> Folders {
    let root = make_root_plan(actor_rng, TEST_ORG_ID, "ctr-root", alice).writer_projection;
    let parent = folder_in(rng, &root, "ctr-parent", alice);
    let recipient = ContainerShareRecipient::User {
        target: &alice.target,
        access_level: "write",
    };
    let (parent, _) =
        share_container_to(rng, &parent, alice, &recipient, "2026-12-28T19:59:00.000Z");
    let child = folder_in(rng, &parent, "ctr-child", alice);

    let mut plan_next = |projection: &Value, known_keks: &StringMap<Zeroizing<[u8; 32]>>| {
        let input = ContainerRotationPlanInput {
            projection,
            keyring_entries_override: None,
            author: ctx.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            checkpoints: &RecipientCheckpoints::none(),
            known_keks,
            signed_at: ctx.now_iso,
        };
        build_container_rekey_plan(&PureRustBulkCrypto, rng, &input).unwrap()
    };
    let mut plan_state = RekeyPlanState::default();
    let mut above: Option<Value> = None;
    for (folder, held) in [
        ("ctr-root", &root),
        ("ctr-parent", &parent),
        ("ctr-child", &child),
    ] {
        let plan = match &above {
            None => plan_next(held, &plan_state.temp_keks),
            Some(above) => {
                let _ = plan_state.carried_container_ids.insert(folder.to_owned());
                let held = rebase_container_writer_projection(held, above).unwrap();
                plan_next(&held, &plan_state.temp_keks)
            }
        };
        let _ = plan_state.temp_keks.insert(
            plan.container_key_epoch_id.clone(),
            plan.container_kek.clone(),
        );
        let projection =
            VerifiedRotationProjection::from_test_value(plan.writer_projection.clone());
        let _ = plan_state
            .projections_by_id
            .insert(folder.to_owned(), projection);
        plan_state
            .authored_paths
            .push(VerifiedRotationProjection::from_rotation_plan(&plan));
        above = Some(plan.writer_projection);
        plan_state
            .mutations
            .push(PlannedContainerMutation::new(plan.head, plan.request));
    }
    let advanced_parent = plan_next(&parent, &StringMap::new());
    let advanced_child =
        rebase_container_writer_projection(&child, &advanced_parent.writer_projection).unwrap();
    for i in 0..(MAX_ROTATION_CONTAINER_REKEYS - 1) {
        carry_folder(&mut plan_state, "ctr-root", format!("ctr-extra-{i:03}"));
    }
    Folders {
        plan_state,
        parent,
        child,
        advanced_parent,
        advanced_child,
    }
}

/// Rotates while the server says to the first commit that the parent is stale. Returns also
/// the manifest hash of the advanced parent, which the server holds only if `is_advanced`.
fn submit_with_stale_parent(seed: u8, is_advanced: bool) -> (Submitted, String) {
    let mut advanced_hash = String::new();
    let submitted = submit_staged(seed, |planning| {
        let folders = plan_folders(planning);
        advanced_hash.clone_from(&folders.advanced_parent.head.manifest_hash);
        let held = if is_advanced {
            let parent = folders.advanced_parent.writer_projection;
            [parent, folders.advanced_child]
        } else {
            [folders.parent, folders.child]
        };
        let answer = move |asked: Asked, trace: &StageTrace| match asked {
            Asked::Folders => Some(encode_container_query_response(&held.each_ref())),
            Asked::Commit if trace.commits.len() == 1 => {
                let stale = json!({
                    "code": CODE_CARRIED_REKEY_STAGE_STALE,
                    "error": "parent stale",
                    "staleContainerIds": ["ctr-parent"]
                });
                Some(status_resp(409, &stale))
            }
            _ => None,
        };
        (folders.plan_state, answer)
    });
    (submitted, advanced_hash)
}

#[test]
fn personal_policy_stage_driver_resigns_stale_parent_and_cascades_to_child() {
    let (submitted, advanced_hash) = submit_with_stale_parent(12, true);
    assert!(submitted.result.is_ok(), "{:?}", submitted.result);
    let trace = submitted.trace;
    assert_eq!(trace.commits.len(), 2);
    assert_eq!(trace.abandoned, 0);
    assert_eq!(trace.uploads.last().unwrap(), &["ctr-parent", "ctr-child"]);
    let [_, parent, child, ..] = submitted.plan_state.mutations.as_slice() else {
        panic!("expected plans of the parent and the child");
    };
    assert_eq!(parent.head.epoch, 4);
    assert_eq!(
        parent.request["event"]["previousManifestHash"],
        advanced_hash
    );
    assert_eq!(
        child.head.state["parentManifestHash"],
        parent.head.manifest_hash
    );
    let new_parent_kek_id = &parent.request["keyEpoch"]["id"];
    assert!(new_parent_kek_id.is_string());
    assert_eq!(
        &child.request["parentKekRef"]["containerKeyEpochId"],
        new_parent_kek_id
    );
}

#[test]
fn personal_policy_stage_driver_returns_citations_when_stale_head_unchanged() {
    // The server holds the same parent: staleness came from a cited policy/user.
    let (submitted, _) = submit_with_stale_parent(13, false);
    let err = submitted.result.unwrap_err();
    assert!(err.is_conflict_with_code(CODE_CARRIED_REKEY_STAGE_STALE));
    assert_eq!(
        submitted.trace.commits.len(),
        1,
        "must not spin 3 futile resign rounds"
    );
    assert_eq!(submitted.trace.abandoned, 1);
    let SyncError::HttpStatus(http_err) = err else {
        panic!("expected HttpStatus");
    };
    let body = http_err.body.unwrap();
    assert_eq!(
        body["staleContainerIds"],
        json!(["ctr-parent", "ctr-child"])
    );
    assert_eq!(body["userIds"], json!([TEST_USER_ID]));
    assert_eq!(body["principalHeads"], json!([]));
}

/// Rotates a personal organization with more folders than fit a request. `refuse` tells its
/// server what to refuse.
fn rotate_with_refusals(
    seed: u8,
    child_seed: u64,
    refuse: impl FnOnce(&mut StatefulPersonalOrgHttp),
) -> (
    Result<PersonalOrgRotationOutcome, SyncError>,
    StatefulPersonalOrgHttp,
) {
    let mut rng = TestRng(seed);
    let root_id = "55555555-5555-4555-8555-555555555555";
    let grant = PrincipalGrantEntry {
        container_id: root_id.to_owned(),
        access_level: "admin".to_owned(),
    };
    let (root, _d1, mut db, _d3, _db3, mut http) = setup_with_admin_grants(&mut rng, &[grant]);
    let mut keys = build_user_keys_map(&mut db);
    let alice = container_owner(&mut rng, &mut keys);
    let root_proj = make_root_plan(&mut rng, ORG_ID, root_id, &alice).writer_projection;
    let mut child_rng = SplitMixRng(child_seed);
    for i in 0..=MAX_ROTATION_CONTAINER_REKEYS {
        let cid = format!("66666666-6666-4666-8666-{i:012}");
        let child = folder_in(&mut child_rng, &root_proj, &cid, &alice);
        let _ = http.extra_containers.insert(cid.clone(), child);
        http.require_carried_ids.push(cid);
    }
    http.container = root_proj;
    refuse(&mut http);

    let clock = FixedClock(NOW_MS);
    let mut held = HeldProjectionCitations::default();
    let mut client = admin_client(&mut http, &clock);
    let mut ports = SyncLanePorts::new(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    let context = OrgRotationContext {
        actor: &keys.actor(&root),
        organization_id: OrganizationId::new(ORG_ID),
        now_ms: NOW_MS,
        now_iso: NOW_ISO,
    };
    let outcome = rotate_personal_org_after_device_removal(&mut ports, &context, None);
    (outcome, http)
}

#[test]
fn personal_org_rotation_retries_404_stage_not_found_and_backs_off_on_limit_reached() {
    // 404 carried_rekey_stage_not_found during real staged chunk upload retries cleanly.
    let (outcome, http) = rotate_with_refusals(71, 0x57A6_0404, |http| {
        http.stage_chunk_refusals = vec![(404, CODE_CARRIED_REKEY_STAGE_NOT_FOUND.to_owned())];
    });
    let outcome = outcome.unwrap();
    assert!(outcome.rotated_admins && outcome.rotated_members);
    assert_eq!(http.commit_count, 2);
    assert_eq!(http.stage_creates, 2);
    assert!(http.stage_chunk_puts >= 6);

    // 409 limit_reached & target_mismatch on POST /carried-rekey-stages must not spin retries.
    for (seed, child_seed, code) in [
        (72, 0x57A6_0409, CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED),
        (73, 0x57A6_0410, CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH),
    ] {
        let (outcome, http) = rotate_with_refusals(seed, child_seed, |http| {
            http.stage_create_refusals = vec![(409, code.to_owned())];
        });
        assert!(outcome.unwrap_err().is_conflict_with_code(code));
        assert_eq!(http.stage_creates, 1);
        assert_eq!(http.stage_chunk_puts, 0);
        assert_eq!(http.commit_count, 0);
    }
}
