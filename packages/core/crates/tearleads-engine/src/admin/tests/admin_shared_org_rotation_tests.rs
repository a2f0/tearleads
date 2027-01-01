//! An administrator gives the groups of a shared organization a new key after a
//! member's key changed.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::repos::incidents::list_security_incidents;

use super::admin_roster_vouching_fixtures::RosterUser;
use super::admin_shared_org_rotation_fixtures::{
    ADMIN_GRP, ALICE, BOB, CAROL, CommitFate, Failure, FounderPin, MEMBER_GRP, Member, ORG_ID,
    SharedOrg,
};
use super::admin_shared_org_rotation_history_fixtures::ManyRng;
use crate::admin::shared_org_rotation::KeyLookState;
use crate::sync::SyncError;
use crate::test_support::TestRng;

const fn linked(user: &RosterUser) -> Member<'_> {
    Member {
        user,
        pin: Some(IdentityPinProvenance::Link),
    }
}

/// Alice, Bob and Carol, after Carol's key changed.
fn org_after_carols_removal(rng: &mut TestRng, founder_pin: &FounderPin) -> SharedOrg {
    let (mut carol, mut phone) = RosterUser::create_with_device(rng, CAROL);
    let mut org = SharedOrg::create_trusting(rng, &[linked(&carol)], founder_pin);
    carol.renew_key(rng, &mut phone);
    org.http.show_user(&carol);
    org
}

const HERS: FounderPin = FounderPin::Hers(IdentityPinProvenance::Link);

/// Alice founded the organization with her root key, which Bob has pinned.
#[test]
fn an_administrator_who_is_not_the_founder_rotates() {
    let mut rng = TestRng(91);
    let mut org = org_after_carols_removal(&mut rng, &HERS);

    let outcome = org.rotate(&mut rng).unwrap();
    assert_eq!(outcome.rotated_group_ids, [MEMBER_GRP]);
    assert!(matches!(outcome.state, KeyLookState::Finished));
    assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, CAROL), 2);
    assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, ALICE), 1);

    // Nothing is left to do.
    assert_eq!(org.rotate_all(&mut rng), [""; 0]);
    assert_eq!(org.http.rotated, [MEMBER_GRP]);
}

/// The whole organization is signed with a root key that is not the one that Bob
/// has pinned as Alice's. The server shows the devices of that key, or Alice's.
#[test]
fn the_root_key_of_an_administrator_comes_from_the_pinned_identity() {
    for shows_her_devices in [false, true] {
        let mut rng = TestRng(92);
        let pinned = FounderPin::Of(Box::new(RosterUser::create(&mut rng, ALICE)));
        let mut org = org_after_carols_removal(&mut rng, &pinned);
        if shows_her_devices && let FounderPin::Of(alice) = &pinned {
            org.http.show_user(alice);
        }

        let outcome = org.rotate(&mut rng).unwrap();
        let KeyLookState::Refused(refusals) = outcome.state else {
            panic!(
                "{shows_her_devices}: expected refusal, got {:?}",
                outcome.state
            );
        };
        assert_eq!(refusals.len(), 1);
        assert!(
            matches!(&*refusals[0].error, SyncError::Keying(_)),
            "{shows_her_devices}: {:?}",
            refusals[0].error
        );
        assert!(outcome.refused_now);
        assert_eq!(
            list_security_incidents(&mut org.bob_device.db, 20)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(org.http.rotated, [""; 0]);
    }
}

/// Bob's install has never seen Alice's identity, which is no fault of the server.
#[test]
fn an_unknown_founder_stops_the_rotation_without_blaming_the_server() {
    let mut rng = TestRng(93);
    let mut org = org_after_carols_removal(&mut rng, &FounderPin::Nobody);

    let outcome = org.rotate(&mut rng).unwrap();
    let KeyLookState::Refused(refusals) = outcome.state else {
        panic!("expected refusal, got {:?}", outcome.state);
    };
    assert_eq!(refusals.len(), 1);
    assert!(outcome.refused_now);
    assert_eq!(org.http.rotated, [""; 0]);
    assert!(
        !matches!(&*refusals[0].error, SyncError::Keying(_)),
        "{:?}",
        refusals[0].error
    );
    let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
    assert_eq!(incidents.len(), 0, "{incidents:?}");
}

/// Nobody may take it for a look that found nothing, or for a refusal.
#[test]
fn a_look_fails_if_the_server_does_not_answer() {
    let org_policy = format!("/principals/organization/{ORG_ID}/policy");
    let carols_chain = format!("/auth/device-states/{CAROL}");
    let members = format!("/principals/group/{MEMBER_GRP}/policy");
    let failures = [
        Failure::Status(503),
        Failure::NoConnection,
        Failure::IsCutOff,
    ];
    for path in [&org_policy, &carols_chain, &members] {
        for failure in failures {
            let mut rng = TestRng(94);
            let mut org = org_after_carols_removal(&mut rng, &HERS);
            org.http.fail(path, failure, 1);

            let outcome = org.rotate(&mut rng);
            assert!(outcome.is_err(), "{path}, {failure:?}: {outcome:?}");
            let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
            assert!(incidents.is_empty(), "{path}, {failure:?}: {incidents:?}");
            assert_eq!(org.rotate_all(&mut rng), [MEMBER_GRP], "{path}");
        }
    }
}

/// `Admins` first, because the others cite it, and `Members` last.
#[test]
fn each_run_rotates_one_group() {
    let mut rng = TestRng(95);
    let (carol, _phone) = RosterUser::create_with_device(&mut rng, CAROL);
    let mut org = SharedOrg::create(&mut rng, &[linked(&carol)]);
    org.renew_founders_key(&mut rng);

    let first = org.rotate(&mut rng).unwrap();
    assert_eq!(first.rotated_group_ids, [ADMIN_GRP]);
    assert!(matches!(first.state, KeyLookState::Unfinished));
    let second = org.rotate(&mut rng).unwrap();
    assert_eq!(second.rotated_group_ids, [MEMBER_GRP]);
    assert!(matches!(second.state, KeyLookState::Finished));
    assert_eq!(org.http.chain_reads(CAROL), 1);
}

/// What an unfinished look has read holds for one state of `Members`, and for a
/// short time.
#[test]
fn an_unfinished_look_reads_again_what_may_have_changed() {
    for (members_changed, minutes, reads) in [(false, 1, 1), (false, 11, 2), (true, 1, 2)] {
        let mut rng = TestRng(96);
        let (mut carol, mut phone) = RosterUser::create_with_device(&mut rng, CAROL);
        let mut org = SharedOrg::create(&mut rng, &[linked(&carol)]);
        org.renew_founders_key(&mut rng);
        let first = org.rotate(&mut rng).unwrap();
        assert!(matches!(first.state, KeyLookState::Unfinished));

        if members_changed {
            // Another administrator finishes the work, after Carol removed a device.
            carol.renew_key(&mut rng, &mut phone);
            org.http.show_user(&carol);
            let mine = std::mem::take(&mut org.look);
            assert_eq!(org.rotate_all(&mut rng), [MEMBER_GRP]);
            org.look = mine;
        }
        let before = org.http.chain_reads(CAROL);
        org.now_ms += minutes * 60_000;
        let _ = org.rotate_all(&mut rng);
        let read_again = org.http.chain_reads(CAROL) - before;
        assert_eq!(read_again + 1, reads, "{members_changed}, {minutes} min");
        assert_eq!(
            org.http.wrapped_epoch(MEMBER_GRP, CAROL),
            if members_changed { 2 } else { 1 }
        );
    }
}

fn create_numbered_members(
    many: &mut ManyRng,
    prefix: &str,
    count: usize,
) -> Vec<(
    RosterUser,
    crate::admin::tests::admin_roster_vouching_fixtures::RosterDevice,
)> {
    (0..count)
        .map(|n| {
            let user_id = format!("{prefix}-{n:012}");
            RosterUser::create_with_device(many, Box::leak(user_id.into_boxed_str()))
        })
        .collect()
}

/// One command has a bounded remote-tape budget (128 steps), and every member costs one.
#[test]
fn a_large_organization_takes_several_runs() {
    let mut rng = TestRng(97);
    let mut many = ManyRng(0);
    let mut members = create_numbered_members(&mut many, "eeeeeeee-eeee-4eee-8eee", 66);
    let everyone: Vec<_> = members.iter().map(|(user, _)| linked(user)).collect();
    let mut org = SharedOrg::create(&mut rng, &everyone);
    let (last, phone) = members.last_mut().unwrap();
    last.renew_key(&mut many, phone);
    org.http.show_user(last);

    let mut runs = Vec::new();
    loop {
        let before = org.http.requests.len();
        let outcome = org.rotate(&mut rng).unwrap();
        runs.push(org.http.requests.len() - before);
        if matches!(outcome.state, KeyLookState::Finished) {
            break;
        }
    }
    assert_eq!(org.http.rotated, [MEMBER_GRP]);
    assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, last.user_id), 2);
    assert!(runs.iter().all(|sent| *sent <= 32), "{runs:?}");
    for (member, _) in &members {
        assert_eq!(org.http.chain_reads(member.user_id), 1);
    }
}

/// Two administrators are online. The slower one finds the work done.
#[test]
fn the_second_administrator_to_rotate_finds_nothing_left_to_do() {
    let mut rng = TestRng(98);
    let mut org = org_after_carols_removal(&mut rng, &HERS);
    org.http.fates = vec![CommitFate::LosesRace];

    let lost = org.rotate(&mut rng).unwrap();
    assert_eq!(lost.rotated_group_ids, [""; 0]);
    assert!(matches!(lost.state, KeyLookState::Unfinished));
    assert_eq!(org.rotate_all(&mut rng), [""; 0]);
    // The one that the other administrator made.
    assert_eq!(org.http.rotated, [MEMBER_GRP]);
}

/// A server that always refuses must not keep the client busy.
#[test]
fn a_rotation_refused_twice_in_a_row_is_an_error() {
    let mut rng = TestRng(99);
    let mut org = org_after_carols_removal(&mut rng, &HERS);
    org.http.fates = vec![CommitFate::IsRefused; 2];

    assert_eq!(org.rotate(&mut rng).unwrap().rotated_group_ids, [""; 0]);
    let err = org.rotate(&mut rng).unwrap_err();
    assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 409));
}

/// The caller has to take over the new keys, even if this run rotates nothing.
#[test]
fn a_rotation_whose_answer_was_lost_is_reported_by_the_next_run() {
    let mut rng = TestRng(100);
    let mut org = org_after_carols_removal(&mut rng, &HERS);
    org.http.fates = vec![CommitFate::AnswerIsLost];
    let _ = org.rotate(&mut rng).unwrap_err();

    let outcome = org.rotate(&mut rng).unwrap();
    assert_eq!(outcome.rotated_group_ids, [MEMBER_GRP]);
    assert_eq!(outcome.effects.committed_requests.len(), 1);
    assert_eq!(org.http.rotated, [MEMBER_GRP]);
    assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, BOB), 1);
}

/// If the final admission read reaches the per-run request limit (`stop_at = 24`),
/// the run yields before starting `rotate_group` instead of risking the 128-step
/// remote tape limit.
#[test]
fn a_run_that_hits_the_request_limit_on_the_last_member_yields_before_rotating() {
    let mut rng = TestRng(101);
    let mut many = ManyRng(101);
    // 1 (Bob) + 2 (org+Admins) + 1 (Members) + 1 (Alice) + 18 members = 23 requests;
    // the 18th member is Observed so `admit_recipients` sends the 24th request
    // (Members history) on the last member and returns `Done` right at `stop_at`.
    let mut members = create_numbered_members(&mut many, "ffffffff-ffff-4fff-8fff", 18);
    let specs: Vec<_> = members
        .iter()
        .enumerate()
        .map(|(idx, (user, _))| {
            if idx + 1 == members.len() {
                Member {
                    user,
                    pin: Some(IdentityPinProvenance::Observed),
                }
            } else {
                linked(user)
            }
        })
        .collect();
    let mut org = SharedOrg::create(&mut rng, &specs);
    let (last, phone) = members.last_mut().unwrap();
    last.renew_key(&mut many, phone);
    org.http.show_user(last);

    let first = org.rotate(&mut rng).unwrap();
    assert_eq!(org.http.requests.len(), 24);
    assert_eq!(first.rotated_group_ids, [""; 0]);
    assert!(matches!(first.state, KeyLookState::Unfinished));

    let second = org.rotate(&mut rng).unwrap();
    assert_eq!(second.rotated_group_ids, [MEMBER_GRP]);
    assert!(matches!(second.state, KeyLookState::Finished));
}

/// When `load_organization` consumes `>= MAX_REQUESTS_PER_RUN` (48) requests
/// on two consecutive runs without making any look progress, the second run
/// returns a protocol error instead of yielding `Unfinished` forever.
#[test]
fn a_stalled_look_at_the_request_limit_returns_an_error() {
    let mut rng = TestRng(102);
    let mut many = ManyRng(102);
    let mut org = SharedOrg::create(&mut rng, &[]);
    org.http.states_per_page = 1;
    // Run 1: 48 new org states at 1 state/page exhausts the 48-request cap
    // during `load_organization`, yielding `Unfinished` once so the history
    // commits to SQLite.
    org.renew_members_key(&mut many, &[], 48);
    let first = org.rotate(&mut rng).unwrap();
    assert!(matches!(first.state, KeyLookState::Unfinished));
    assert!(org.http.requests.len() >= 48);

    // Run 2: another 48 pages during `load_organization` again leaves zero
    // budget for `look_for_outdated_groups`, so the stalled look fails cleanly.
    org.renew_members_key(&mut many, &[], 48);
    let err = org.rotate(&mut rng).unwrap_err();
    assert!(
        err.to_string().contains("without making progress"),
        "unexpected error: {err}"
    );
}
