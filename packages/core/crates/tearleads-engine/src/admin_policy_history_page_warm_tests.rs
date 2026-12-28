#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Tests for PR 4: zero-HTTP warm reads, O(1) delta directory fetches,
//! tampered-cache fallback, bounded parallel group verification, and
//! zero-HTTP local-first policy history snapshots.

use std::collections::VecDeque;

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::principal_history::read_organization_policy_directories_range;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::policy_history_page_local::{
    LocalPolicyHistoryPrincipalType, read_local_policy_history_page,
};
use crate::admin::policy_history_page_parallel::{
    MAX_PARALLEL_GROUP_READS, PolicyHistoryParallelProgress,
};
use crate::admin::policy_history_page_step::{
    PolicyHistoryPageReadStep, is_org_policy_window_warm,
};
use crate::admin_group_commit_fixtures::{ADMINS, ORG, SIGNED_AT, TEAM};
use crate::admin_policy_history_page_fixtures::{
    GROUP_C, GROUP_D, GROUP_E, OTHER_TEAM, World, create, grant, new_device, query,
};
use crate::admin_policy_history_page_tests::{group_change, versions};
use crate::test_support::TempTestDir;

const ORIGIN: &str = "https://api.example.test";

#[test]
fn warm_org_policy_page_serves_offline_with_zero_http_including_projection_only_device() {
    let mut world = World::with_team();
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-warm-zero-http");
    let mut device = new_device(&dir);

    let first = server.read(&mut device, world.read(None)).unwrap();
    assert_eq!(versions(&first), [4, 3, 2, 1]);
    assert_eq!(
        group_change(&first["entries"][0], TEAM)["groupDetailsStatus"],
        "ready"
    );
    assert!(is_org_policy_window_warm(&mut device, ORG, &world.org.state_hash).unwrap());

    // Completely offline warm read must issue ZERO HTTP requests.
    server.asked.clear();
    server.answers = 0;
    let warm = server.read(&mut device, world.read(None)).unwrap();
    assert!(
        server.asked.is_empty(),
        "expected 0 HTTP: {:?}",
        server.asked
    );
    assert_eq!(warm, first);

    // Non-admin / projection-only device (no principal_policy_bundles rows):
    // verified history index + bound directories still satisfy warmth and 0-HTTP read.
    let _ = device
        .exec(&SqlQuery {
            sql: "DELETE FROM principal_policy_bundles".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert!(is_org_policy_window_warm(&mut device, ORG, &world.org.state_hash).unwrap());
    let warm_non_admin = server.read(&mut device, world.read(None)).unwrap();
    assert!(
        server.asked.is_empty(),
        "expected 0 HTTP for projection-only device: {:?}",
        server.asked
    );
    assert_eq!(warm_non_admin, first);
}

fn warm_team_then_commit_v5(
    dir_name: &str,
) -> (
    World,
    TempTestDir,
    tearleads_sqlite::NativeSqliteConnection,
    crate::admin_policy_history_page_fixtures::Server,
) {
    let mut world = World::with_team();
    let mut server = world.server();
    let dir = TempTestDir::new(dir_name);
    let mut device = new_device(&dir);
    let _ = server.read(&mut device, world.read(None)).unwrap();
    world.commit("regrant", &grant("write"));
    let server_v5 = world.server();
    (world, dir, device, server_v5)
}

#[test]
fn plus_one_org_version_uses_delta_org_delta_directory_and_single_delta_group() {
    let (world, _dir, mut device, mut server_v5) =
        warm_team_then_commit_v5("history-page-delta-v5");

    let page_v5 = server_v5.read(&mut device, world.read(None)).unwrap();
    assert_eq!(versions(&page_v5), [5, 4, 3, 2, 1]);
    assert_eq!(
        group_change(&page_v5["entries"][0], TEAM)["grantChanges"][0]["nextAccess"],
        "write"
    );
    assert_eq!(
        server_v5.asked.len(),
        3,
        "expected 1 delta org + 1 delta directory + 1 delta group, got: {:?}",
        server_v5.asked
    );
    assert!(
        server_v5.asked[0].starts_with(&format!("/principals/organization/{ORG}/policy"))
            && query(&server_v5.asked[0], "afterVersion") == "4",
        "expected delta org history afterVersion=4, got {}",
        server_v5.asked[0]
    );
    assert!(
        server_v5.asked[1].starts_with(&format!("/organizations/{ORG}/policy-history"))
            && query(&server_v5.asked[1], "beforeVersion") == "6"
            && query(&server_v5.asked[1], "afterVersion") == "4",
        "expected delta directory afterVersion=4, got {}",
        server_v5.asked[1]
    );
    assert!(
        server_v5.asked[2].starts_with("/principals/history")
            && query(&server_v5.asked[2], "afterVersion") == "2",
        "expected single delta Team group projection read afterVersion=2, got {}",
        server_v5.asked[2]
    );
}

#[test]
fn tampered_cached_directory_ciphertext_rejects_cache_and_recovers_from_server() {
    let mut world = World::with_team();
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-tamper");
    let mut device = new_device(&dir);

    let authentic = server.read(&mut device, world.read(None)).unwrap();
    // Tamper v4's ciphertext with v1's valid v2 descriptor (so descriptor parsing
    // succeeds, AND keep payload_ciphertext_hash column untouched so only
    // recomputing SHA-256 over ciphertext catches the forgery!).
    let dirs = read_organization_policy_directories_range(&mut device, ORG, 1, 4).unwrap();
    let forged_ciphertext = dirs[0].ciphertext.clone();
    let authentic_v4_ciphertext = dirs[3].ciphertext.clone();
    assert_ne!(forged_ciphertext, authentic_v4_ciphertext);
    let _ = device
        .exec(&SqlQuery {
            sql: "UPDATE organization_policy_directories SET ciphertext = ?1 WHERE organization_id = ?2 AND version = 4".to_owned(),
            bindings: vec![
                SqlValue::Text(forged_ciphertext),
                SqlValue::Text(ORG.to_owned()),
            ],
        })
        .unwrap();

    // Warmth check & local snapshot must NEVER trust or render the forged row.
    assert!(!is_org_policy_window_warm(&mut device, ORG, &world.org.state_hash).unwrap());
    let local = read_local_policy_history_page(
        &mut device,
        ORG,
        LocalPolicyHistoryPrincipalType::Organization,
        ORG,
        &world.org.state_hash,
        None,
    )
    .unwrap()
    .expect("org history entries are still verified locally");
    assert!(!local.is_complete);
    assert!(
        local.page["entries"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["groupChanges"].is_null())
    );

    // PolicyHistoryPageReadStep must fall back to server (requesting afterVersion=3
    // since v1..=v3 are intact and v4 is tampered), overwrite the tampered row,
    // and return the authentic v4 grant change!
    server.asked.clear();
    let repaired = server.read(&mut device, world.read(None)).unwrap();
    assert_eq!(repaired, authentic);
    assert!(
        server
            .asked
            .iter()
            .any(|p| p.starts_with(&format!("/organizations/{ORG}/policy-history"))),
        "must fetch authentic directory from server: {:?}",
        server.asked
    );
    let repaired_dirs = read_organization_policy_directories_range(&mut device, ORG, 4, 4).unwrap();
    assert_eq!(repaired_dirs[0].ciphertext, authentic_v4_ciphertext);
}

#[test]
fn parallel_group_verification_runs_admins_first_then_fans_out_up_to_four() {
    let mut world = World::with_team();
    for gid in [OTHER_TEAM, GROUP_C, GROUP_D, GROUP_E] {
        world.commit_to(gid, "create", &create());
    }
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-parallel");
    let mut device = new_device(&dir);

    let mut step = PolicyHistoryPageReadStep::new(world.read(None));
    let mut pending: VecDeque<(u64, String)> = VecDeque::new();
    let mut max_concurrent = 0_usize;
    let mut saw_admins_solo = false;
    let mut saw_fanout_four = false;
    let mut progress_ticks = 0_usize;

    match step
        .step_parallel(&mut device, ORIGIN, SIGNED_AT, None, 1)
        .unwrap()
    {
        PolicyHistoryParallelProgress::Waiting { dispatch, .. } => {
            assert_eq!(dispatch.len(), 1);
            pending.extend(dispatch);
        }
        PolicyHistoryParallelProgress::Done { .. } => {
            panic!("cold device cannot finish in 0 HTTP")
        }
    }

    let admins_hash = server.newest_hash(ADMINS);
    let page: Value = loop {
        max_concurrent = max_concurrent.max(pending.len());
        let (slot_id, path) = pending.pop_front().expect("must have in-flight request");
        if path.starts_with("/principals/history") && query(&path, "grant") == admins_hash {
            assert!(
                pending.is_empty(),
                "Admins must verify alone before other groups start"
            );
            saw_admins_solo = true;
        }
        let body = server.answer(&path);
        let free = MAX_PARALLEL_GROUP_READS.saturating_sub(pending.len());
        match step
            .step_parallel(&mut device, ORIGIN, SIGNED_AT, Some((slot_id, body)), free)
            .unwrap()
        {
            PolicyHistoryParallelProgress::Waiting {
                dispatch,
                progressed,
                reset_siblings,
            } => {
                assert!(!reset_siblings);
                if progressed {
                    progress_ticks += 1;
                }
                if dispatch.len() == MAX_PARALLEL_GROUP_READS {
                    saw_fanout_four = true;
                }
                pending.extend(dispatch);
                assert!(pending.len() <= MAX_PARALLEL_GROUP_READS);
            }
            PolicyHistoryParallelProgress::Done { page, progressed } => {
                assert!(
                    progressed,
                    "final verified group answer must report progressed"
                );
                break page;
            }
        }
    };

    assert!(saw_admins_solo, "Admins must be verified first alone");
    assert!(saw_fanout_four, "expected 4-way parallel group fan-out");
    assert_eq!(max_concurrent, MAX_PARALLEL_GROUP_READS);
    assert!(
        progress_ticks >= 6,
        "expected progressive ticks for org + dirs + groups, got {progress_ticks}"
    );

    // Parallel output must match sequential read byte-for-byte.
    let dir_seq = TempTestDir::new("history-page-seq-compare");
    let mut dev_seq = new_device(&dir_seq);
    let seq_page = world.server().read(&mut dev_seq, world.read(None)).unwrap();
    assert_eq!(page, seq_page);
}

#[test]
fn local_snapshot_reports_none_then_partial_pending_then_ready() {
    let mut world = World::with_team();
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-local-snapshot");
    let mut device = new_device(&dir);
    let read_local = |dev: &mut _| {
        read_local_policy_history_page(
            dev,
            ORG,
            LocalPolicyHistoryPrincipalType::Organization,
            ORG,
            &world.org.state_hash,
            None,
        )
        .unwrap()
    };

    // 1. Cold device: None.
    assert!(read_local(&mut device).is_none());

    // 2. Drive step_parallel past org history -> entries ready, directories not yet persisted.
    let mut step = PolicyHistoryPageReadStep::new(world.read(None));
    let PolicyHistoryParallelProgress::Waiting { dispatch, .. } = step
        .step_parallel(&mut device, ORIGIN, SIGNED_AT, None, 1)
        .unwrap()
    else {
        panic!("expected org history GET");
    };
    let ans1 = server.answer(&dispatch[0].1);
    let PolicyHistoryParallelProgress::Waiting {
        dispatch: d2,
        progressed,
        ..
    } = step
        .step_parallel(
            &mut device,
            ORIGIN,
            SIGNED_AT,
            Some((dispatch[0].0, ans1)),
            1,
        )
        .unwrap()
    else {
        panic!("expected directory GET");
    };
    assert!(progressed);
    let after_org = read_local(&mut device).expect("org history entries available locally");
    assert_eq!(after_org.page["entries"].as_array().unwrap().len(), 4);
    assert!(!after_org.is_complete);
    assert!(
        after_org.page["entries"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["groupChanges"].is_null())
    );

    // 3. Deliver directories -> group changes visible with Pending details before group fetches.
    let ans2 = server.answer(&d2[0].1);
    let _ = step
        .step_parallel(&mut device, ORIGIN, SIGNED_AT, Some((d2[0].0, ans2)), 4)
        .unwrap();
    let after_dirs = read_local(&mut device).expect("directories available locally");
    assert!(!after_dirs.is_complete);
    let team_pending = group_change(&after_dirs.page["entries"][0], TEAM);
    assert_eq!(team_pending["groupDetailsStatus"], "pending");
    assert!(team_pending["changes"].is_null());
    assert!(team_pending["grantChanges"].is_null());

    // 4. Finish full read -> local snapshot is complete and Ready.
    let _ = server.read(&mut device, world.read(None)).unwrap();
    let ready = read_local(&mut device).unwrap();
    assert!(ready.is_complete);
    let team_ready = group_change(&ready.page["entries"][0], TEAM);
    assert_eq!(team_ready["groupDetailsStatus"], "ready");
    assert!(team_ready["changes"].is_array());
}

#[test]
fn deleted_group_withheld_by_server_reports_unavailable_status_and_no_progress() {
    let mut del_world = World::with_team();
    del_world.commit_to(OTHER_TEAM, "create-other", &create());
    del_world.commit("regrant", &grant("write"));
    del_world.commit("delete", &GroupCommitChange::Delete);
    let mut del_server = del_world.server();
    let dir_del = TempTestDir::new("history-page-deleted-unavail");
    let mut dev_del = new_device(&dir_del);
    del_server.sync_checkpoint(&mut dev_del, TEAM);
    let mut step = PolicyHistoryPageReadStep::new(del_world.read(Some(6)));
    let mut pending = VecDeque::new();
    let mut incoming = None;
    let (del_page, final_progressed) = loop {
        match step
            .step_parallel(&mut dev_del, ORIGIN, SIGNED_AT, incoming, 4)
            .unwrap()
        {
            PolicyHistoryParallelProgress::Waiting { dispatch, .. } => {
                for item in dispatch {
                    if item.1.contains(TEAM) {
                        pending.push_back(item);
                    } else {
                        pending.push_front(item);
                    }
                }
                let (slot_id, path) = pending.pop_front().unwrap();
                incoming = Some((slot_id, del_server.answer(&path)));
            }
            PolicyHistoryParallelProgress::Done { page, progressed } => break (page, progressed),
        }
    };
    let withheld = group_change(&del_page["entries"][1], TEAM);
    assert_eq!(withheld["groupDetailsStatus"], "unavailable");
    assert_eq!(withheld["changes"], Value::Null);
    assert_eq!(withheld["grantChanges"], Value::Null);
    assert!(
        !final_progressed,
        "final withheld deleted-group response must report progressed: false"
    );
}

#[test]
fn warmer_replay_from_start_preserves_after_version_delta_on_plus_one_group_edit() {
    use crate::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep};
    use std::collections::BTreeMap;

    let (world, _dir, mut device, mut server_v5) =
        warm_team_then_commit_v5("history-page-warmer-replay-delta");
    // Simulate `OrganizationCheckRun` replaying `PolicyHistoryPageReadStep` from
    // `Phase::Start` after each HTTP answer with a recorded-response cache.
    let mut recorded: BTreeMap<String, Value> = BTreeMap::new();
    let page = loop {
        let mut step = PolicyHistoryPageReadStep::new(world.read(None));
        let mut incoming = None;
        let outcome = loop {
            match step.step(&mut device, ORIGIN, SIGNED_AT, incoming).unwrap() {
                VerifiedReadProgress::Done(page) => break Some(page),
                VerifiedReadProgress::Get(path) => {
                    if let Some(cached) = recorded.get(&path) {
                        incoming = Some(Ok(cached.clone()));
                        continue;
                    }
                    let answer = server_v5.answer(&path).unwrap();
                    let _ = recorded.insert(path, answer);
                    break None;
                }
            }
        };
        if let Some(page) = outcome {
            break page;
        }
    };
    assert_eq!(versions(&page), [5, 4, 3, 2, 1]);
    assert_eq!(server_v5.asked.len(), 3, "{:?}", server_v5.asked);
    assert_eq!(query(&server_v5.asked[1], "beforeVersion"), "6");
    assert_eq!(query(&server_v5.asked[1], "afterVersion"), "4");
}
