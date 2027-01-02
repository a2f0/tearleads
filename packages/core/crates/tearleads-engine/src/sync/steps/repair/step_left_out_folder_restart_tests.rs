//! The app was restarted, and the lane has read no group yet. A folder is compared with
//! the state of its groups that this device has verified, which takes one read of them.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use crate::admin::tests::admin_group_commit_fixtures::{BOB, CAROL, SIGNED_AT, TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_test_helpers::authed_mock_client;

use crate::sync::SyncError;
use crate::sync::mutations::{ContainerShareRecipient, Ports, SyncLanePorts, share_container};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::repair::step_left_out_folder_fixtures::{FOLDER, LeftOut};
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, CLOCK, Team, grant, remove,
};

/// Alice shares the folder, as her page has loaded it, with Carol.
fn share(left_out: &mut LeftOut) -> SyncError {
    let old = left_out.old.clone();
    let mut rng = left_out.rng();
    let ended = left_out.run(|team, http| {
        let carol = team.here.carol.actor();
        let recipient = ContainerShareRecipient::User {
            target: &carol.target,
            access_level: "read",
        };
        let mut ports: MutationPorts<'_, '_, Ports<_, _, _, _, _>> = MutationPorts {
            exec: &mut team.lane,
            storage: &mut team.here.storage,
            client: &mut authed_mock_client(http, &CLOCK),
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held: &mut HeldProjectionCitations::default(),
        };
        ports.retry_with_current(SIGNED_AT, |ports| {
            let ctx = ports.exec.mutation_context(SIGNED_AT);
            share_container(
                &mut SyncLanePorts::new(
                    ports.storage,
                    ports.client,
                    ports.crypto,
                    ports.rng,
                    ports.held,
                ),
                FOLDER,
                old.clone(),
                &recipient,
                None,
                &ctx,
                &mut StringMap::new(),
            )
        })
    });
    ended.map(drop).expect_err("the server takes no share")
}

/// Restarts the app on a device that never stored a state of the group. It only keeps
/// which one it has verified.
fn restart_after_only_syncing(team: &mut Team) {
    let query = SqlQuery {
        sql: "DELETE FROM principal_policy_bundles WHERE principal_id = ?1".to_owned(),
        bindings: vec![SqlValue::Text(TEAM.to_owned())],
    };
    let forgotten = team.here.storage.exec(&query).unwrap();
    assert!(forgotten.rows_affected > 0);
    team.restart_lane();
}

#[test]
fn a_folder_is_compared_with_groups_that_the_lane_does_not_hold() {
    let mut left_out = LeftOut::unheard_of();
    left_out.team.read_history_on_the_page();
    left_out.team.restart_lane();
    let _ = share(&mut left_out);
    left_out.assert_new_key_before("share");
}

#[test]
fn a_group_that_was_only_synced_is_read_again() {
    let mut left_out = LeftOut::new();
    restart_after_only_syncing(&mut left_out.team);
    let _ = share(&mut left_out);
    left_out.assert_new_key_before("share");
    // The group, the organization, and its Admins group, each of them once.
    assert_eq!(left_out.policy_reads(), (1, 3));

    let _ = share(&mut left_out);
    assert_eq!(left_out.policy_reads(), (0, 0));
}

/// The group got access to another folder, which changes its state but not its key. The
/// folder names the state before that, or the one after it, of which a device that is
/// behind has not heard.
#[test]
fn a_change_that_keeps_the_groups_key_gives_its_folders_no_new_one() {
    for (named, is_behind) in [(BEFORE, false), (AFTER, true)] {
        let mut team = Team::new();
        team.serve_instead(&[("grant", grant())]);
        let [before, after] = &team.states;
        assert_eq!((before.version, after.version), (3, 4));
        assert_eq!(before.key_epoch, after.key_epoch);
        if !is_behind {
            team.read_folder_shared_with(AFTER, "ctr-after").unwrap();
        }
        restart_after_only_syncing(&mut team);
        let group = team.states[named].clone();
        let mut left_out = LeftOut::shared_with(team, &group);
        for reads in [(1, 3), (0, 0)] {
            let _ = share(&mut left_out);
            let writes = left_out.writes();
            let names: Vec<&str> = writes.iter().map(|(name, _)| *name).collect();
            assert_eq!(names, ["share"], "is_behind: {is_behind}");
            assert_eq!(left_out.policy_reads(), reads, "is_behind: {is_behind}");
        }
        assert_eq!(left_out.team.verified_version(), Some(4));
        left_out.assert_incidents(0);
    }
}

/// An answer that breaks off says nothing about the group.
#[test]
fn a_read_that_fails_is_no_incident_and_is_tried_again() {
    let mut left_out = LeftOut::new();
    restart_after_only_syncing(&mut left_out.team);
    left_out.cuts_groups_off = true;
    let failed = share(&mut left_out);
    assert!(!matches!(failed, SyncError::Keying(_)), "{failed:?}");
    assert_eq!(left_out.policy_reads().0, 1, "{failed:?}");
    left_out.assert_nothing_written();
    left_out.assert_incidents(0);

    left_out.cuts_groups_off = false;
    let _ = share(&mut left_out);
    left_out.assert_new_key_before("share");
}

/// The state that a folder names is only where the reading starts. The answer must also
/// contain the newest state that this device has verified.
#[test]
fn a_newer_state_that_does_not_follow_the_verified_one_is_refused() {
    for is_held in [true, false] {
        let mut team = Team::new();
        team.read_history_on_the_page();
        team.serve_instead(&[("remove-carol", remove(CAROL)), ("remove-bob", remove(BOB))]);
        let group = team.states[AFTER].clone();
        assert_eq!((team.verified_version(), group.version), (Some(4), 5));
        if !is_held {
            team.restart_lane();
        }
        let mut left_out = LeftOut::shared_with(team, &group);
        assert_refused(&mut left_out, KeyingVerificationCode::StalePredecessor);
        let team = &mut left_out.team;
        let held = is_held.then_some(&team.states[BEFORE]);
        assert_eq!(team.lane.group_policies().get(TEAM), held);
        assert_eq!(team.verified_version(), Some(4));
    }
}

#[test]
fn another_state_with_the_version_of_the_verified_one_is_refused() {
    let team = Team::new();
    let mut group = team.states[BEFORE].clone();
    group.state_hash = "ab".repeat(32);
    let mut left_out = LeftOut::shared_with(team, &group);
    left_out.team.restart_lane();
    assert_refused(&mut left_out, KeyingVerificationCode::HashMismatch);
    assert!(left_out.team.lane.group_policies().get(TEAM).is_none());
    assert_eq!(left_out.team.verified_version(), Some(3));
}

/// Nothing is written below the folder, and there is an incident of the group.
fn assert_refused(left_out: &mut LeftOut, code: KeyingVerificationCode) {
    let refused = share(left_out);
    assert!(left_out.writes().is_empty(), "{refused:?}");
    assert!(
        matches!(&refused, SyncError::Keying(KeyingRefusal { kind, .. })
            if *kind == KeyingRefusalKind::Verification(code)),
        "{refused:?}"
    );
    let incidents = list_security_incidents(&mut left_out.team.here.storage, 10).unwrap();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
    assert_eq!(incidents[0].code, code.as_str());
    assert_eq!(incidents[0].object_id.as_deref(), Some(TEAM));
}
