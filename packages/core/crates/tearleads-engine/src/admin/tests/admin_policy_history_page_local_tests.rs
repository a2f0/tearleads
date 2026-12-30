#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Security and edge-case tests for local group snapshots, storage error
//! propagation in `is_org_policy_window_warm`, and parallel `reset_siblings`.

use std::collections::VecDeque;

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::RepoError;

use super::admin_group_commit_fixtures::{ADMINS, ORG, SIGNED_AT, TEAM};
use super::admin_policy_history_page_fixtures::{
    GROUP_C, GROUP_D, GROUP_E, OTHER_TEAM, World, create, grant, new_device,
};
use super::admin_policy_history_page_tests::versions;
use crate::admin::policy_history_page_local::{
    LocalPolicyHistoryPrincipalType, read_local_policy_history_page,
};
use crate::admin::policy_history_page_parallel::{
    MAX_PARALLEL_GROUP_READS, PolicyHistoryParallelProgress,
};
use crate::admin::policy_history_page_step::{
    PolicyHistoryPageReadStep, is_org_policy_window_warm,
};
use crate::sync::SyncError;
use crate::test_support::TempTestDir;

const ORIGIN: &str = "https://api.example.test";

fn exec_sql<S: StoragePort>(dev: &mut S, sql: &str) {
    let _ = dev
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
}

fn read_team_local<S: StoragePort>(
    dev: &mut S,
    hash: &str,
) -> Result<Option<crate::admin::policy_history_page_local::LocalPolicyHistorySnapshot>, SyncError>
{
    read_local_policy_history_page(
        dev,
        ORG,
        LocalPolicyHistoryPrincipalType::Group,
        TEAM,
        hash,
        None,
    )
}

fn assert_false_team(err: &SyncError, label: &str) {
    assert!(
        matches!(
            err,
            SyncError::Repo(RepoError::FalseGroupPolicy(fg))
                if fg.organization_id == ORG && fg.group_id == TEAM
        ),
        "{label}: expected FalseGroupPolicy for {TEAM}, got {err:?}"
    );
}

fn team_world(step: &str, access: &str) -> World {
    let mut world = World::with_team();
    world.commit(step, &grant(access));
    world
}

#[test]
fn local_group_snapshot_verifies_against_directory_and_rejects_false_group_policy() {
    let mut world = team_world("regrant", "write");
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-local-group-security");
    let mut device = new_device(&dir);

    // Warm the organization and Team histories on device.
    let _ = server.read(&mut device, world.read(None)).unwrap();
    let team_hash = server.newest_hash(TEAM);

    // 1. Valid local group snapshot works on both bundle-holding and projection-only devices.
    let snap = read_team_local(&mut device, &team_hash)
        .unwrap()
        .expect("valid local group snapshot");
    assert!(snap.is_complete);
    assert_eq!(versions(&snap.page), [4, 3, 2, 1]);

    // Projection-only device (no principal_policy_bundles rows) still verifies via bound directory.
    exec_sql(&mut device, "DELETE FROM principal_policy_bundles");
    let proj_snap = read_team_local(&mut device, &team_hash)
        .unwrap()
        .expect("projection-only device local group snapshot");
    assert!(proj_snap.is_complete);
    assert_eq!(proj_snap.page, snap.page);

    // 2. Without a verified local org directory, local group snapshot fails closed (returns None).
    exec_sql(&mut device, "DELETE FROM organization_policy_directories");
    assert!(read_team_local(&mut device, &team_hash).unwrap().is_none());

    // 3. Forged/forked group history (bundle AND prefix-only) must fail closed with FalseGroupPolicy.
    let mut forged_world = team_world("fork-team", "admin");
    let forged_server = forged_world.server();
    let forged_team_hash = forged_server.newest_hash(TEAM);

    let dir_forged = TempTestDir::new("history-page-local-group-forged");
    let mut forged_dev = new_device(&dir_forged);
    // Honest org directory is held locally (names TEAM at world's v4),
    // while forged_world's forked v4 TEAM policy was previously stored.
    world.copy_to(&mut forged_dev, "organization", ORG);
    forged_world.copy_to(&mut forged_dev, "group", TEAM);
    let err = read_team_local(&mut forged_dev, &forged_team_hash)
        .expect_err("forged group bundle must fail closed");
    assert_false_team(&err, "bundle");

    // Also verify prefix-only forged group (no principal_policy_bundles row for TEAM).
    exec_sql(
        &mut forged_dev,
        "DELETE FROM principal_policy_bundles WHERE principal_type = 'group'",
    );
    let mut forged_srv = forged_world.server();
    let dir_prefix = TempTestDir::new("history-page-local-group-forged-prefix");
    let mut prefix_dev = new_device(&dir_prefix);
    let _ = forged_srv
        .read(&mut prefix_dev, forged_world.read(None))
        .unwrap();
    // Replace org bundle/checkpoint with the honest org that names TEAM at world's v4 (forked).
    exec_sql(&mut prefix_dev, "DELETE FROM principal_policy_bundles");
    exec_sql(&mut prefix_dev, "DELETE FROM principal_policy_checkpoints");
    world.copy_to(&mut prefix_dev, "organization", ORG);
    let prefix_err = read_team_local(&mut prefix_dev, &forged_team_hash)
        .expect_err("forged prefix-only group history must fail closed");
    assert_false_team(&prefix_err, "prefix-only");
}

#[test]
fn is_org_policy_window_warm_propagates_storage_errors_and_handles_false_group_policy() {
    // 1. False group policy returns Ok(false) so the warmer runs remote verification & reports it.
    let mut world = team_world("regrant", "write");
    let mut server = world.server();
    let dir_false = TempTestDir::new("warm-false-group");
    let mut dev_false = new_device(&dir_false);
    let _ = server.read(&mut dev_false, world.read(None)).unwrap();
    let mut forked = team_world("fork", "admin");
    exec_sql(
        &mut dev_false,
        "DELETE FROM principal_policy_checkpoints WHERE principal_type = 'group'",
    );
    forked.copy_to(&mut dev_false, "group", TEAM);
    assert!(
        !is_org_policy_window_warm(&mut dev_false, ORG, &world.org.state_hash)
            .expect("false group policy should return Ok(false) rather than error"),
    );

    // 2. Genuine SQLite storage error inside resolve_local_page_groups must propagate as Err.
    let dir_err = TempTestDir::new("warm-storage-err");
    let mut dev_err = new_device(&dir_err);
    let _ = server.read(&mut dev_err, world.read(None)).unwrap();
    exec_sql(&mut dev_err, "DROP TABLE principal_policy_bundles");
    let err = is_org_policy_window_warm(&mut dev_err, ORG, &world.org.state_hash)
        .expect_err("storage error must propagate instead of returning Ok(false)");
    assert!(
        matches!(err, SyncError::Repo(RepoError::Storage(_))),
        "expected storage error, got {err:?}"
    );
}

#[test]
fn parallel_step_restarts_and_resets_siblings_when_overtaken_by_sync() {
    let mut world = World::with_team();
    for group in [OTHER_TEAM, GROUP_C, GROUP_D, GROUP_E] {
        world.commit_to(group, "create", &create());
    }
    let mut older_server = world.server();
    let mut newer_world = World::with_team();
    for group in [OTHER_TEAM, GROUP_C, GROUP_D, GROUP_E] {
        newer_world.commit_to(group, "create", &create());
    }
    newer_world.move_on(true);
    let mut newer_server = newer_world.server();

    let dir = TempTestDir::new("history-page-parallel-overtaken");
    let mut device = new_device(&dir);
    let mut step = PolicyHistoryPageReadStep::new(world.read(None));

    // Drive through org history, directories, and Admins until 4 sibling group slots are in flight.
    let mut in_flight: VecDeque<(u64, String)> = VecDeque::new();
    let PolicyHistoryParallelProgress::Waiting { dispatch, .. } = step
        .step_parallel(&mut device, ORIGIN, SIGNED_AT, None, 1)
        .unwrap()
    else {
        panic!("expected initial org GET");
    };
    in_flight.extend(dispatch);

    let mut team_slot = None;
    while in_flight.len() < MAX_PARALLEL_GROUP_READS {
        let (slot_id, path) = in_flight.pop_front().unwrap();
        let ans = older_server.answer(&path);
        let budget = MAX_PARALLEL_GROUP_READS.saturating_sub(in_flight.len());
        let PolicyHistoryParallelProgress::Waiting {
            dispatch,
            reset_siblings,
            ..
        } = step
            .step_parallel(&mut device, ORIGIN, SIGNED_AT, Some((slot_id, ans)), budget)
            .unwrap()
        else {
            panic!("expected waiting before 4-way fanout");
        };
        assert!(!reset_siblings);
        in_flight.extend(dispatch);
        if in_flight.len() == MAX_PARALLEL_GROUP_READS {
            let team_hash = older_server.newest_hash(TEAM);
            team_slot = in_flight
                .iter()
                .find(|(_, p)| p.contains(&team_hash))
                .cloned();
        }
    }
    let (team_slot_id, team_path) = team_slot.expect("TEAM must be among the 4 parallel slots");
    let stale_team_answer = older_server.answer(&team_path);

    // Sync overtakes TEAM, Admins, and ORG on the device while the 4 parallel slots are in flight!
    // Deliver the stale TEAM answer first (CaughtUpHistoryRead sees TEAM's newer checkpoint and
    // asks for TEAM's newer hash, which cites Admins v2 -> fails against older Admins v1 ->
    // is_overtaken() triggers restart_from_start with reset_siblings=true!).
    newer_server.sync_checkpoint(&mut device, ORG);
    newer_server.sync_checkpoint(&mut device, ADMINS);
    newer_server.sync_checkpoint(&mut device, TEAM);

    let mut saw_reset_siblings = false;
    let mut next_slot = Some((team_slot_id, stale_team_answer));
    let mut restarted_queue: VecDeque<(u64, String)> = VecDeque::new();
    let page = loop {
        let incoming = if let Some(first) = next_slot.take() {
            first
        } else {
            let (slot_id, path) = restarted_queue.pop_front().unwrap();
            let ans = newer_server.answer(&path);
            (slot_id, ans)
        };
        let budget = MAX_PARALLEL_GROUP_READS.saturating_sub(restarted_queue.len());
        match step
            .step_parallel(&mut device, ORIGIN, SIGNED_AT, Some(incoming), budget)
            .unwrap()
        {
            PolicyHistoryParallelProgress::Waiting {
                dispatch,
                reset_siblings,
                ..
            } => {
                if reset_siblings {
                    saw_reset_siblings = true;
                    restarted_queue.clear();
                }
                restarted_queue.extend(dispatch);
            }
            PolicyHistoryParallelProgress::Done { page, .. } => break page,
        }
    };
    assert!(
        saw_reset_siblings,
        "overtaken parallel group must trigger reset_siblings=true"
    );
    assert_eq!(versions(&page), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
}

#[test]
fn unanswered_directory_done_reports_progressed_false() {
    let mut world = World::with_team();
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-unanswered-no-progress");
    let mut device = new_device(&dir);
    let mut step = PolicyHistoryPageReadStep::new(world.read(None));
    let mut advance = |incoming| {
        step.step_parallel(&mut device, ORIGIN, SIGNED_AT, incoming, 1)
            .unwrap()
    };
    let PolicyHistoryParallelProgress::Waiting { dispatch: d1, .. } = advance(None) else {
        panic!("expected org history GET");
    };
    let PolicyHistoryParallelProgress::Waiting { dispatch: d2, .. } =
        advance(Some((d1[0].0, server.answer(&d1[0].1))))
    else {
        panic!("expected directory GET");
    };
    let offline = SyncError::http_status(503, None, "offline".to_owned(), None, None);
    let PolicyHistoryParallelProgress::Done { page, progressed } =
        advance(Some((d2[0].0, Err(offline))))
    else {
        panic!("expected unanswered directory Done");
    };
    assert!(
        !progressed,
        "unanswered fallback must not report progressed"
    );
    assert!(page["entries"][0]["groupChanges"].is_null());
}
