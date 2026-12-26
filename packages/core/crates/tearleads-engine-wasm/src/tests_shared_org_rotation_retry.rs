//! Pure state-machine unit tests for [`SharedOrgRotationRetry`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use super::{
    GroupKeyRefusalRecord, MAX_SHARED_KEY_LOOK_RUNS, SharedKeyRotationTimingMs,
    SharedOrgRotationEvent, SharedOrgRotationOutcome, SharedOrgRotationRetry,
};

const ALICE: &str = "alice";
const BOB: &str = "bob";
const TEAM: &str = "org-team";
const CLUB: &str = "org-club";

fn timing() -> SharedKeyRotationTimingMs {
    SharedKeyRotationTimingMs {
        after_connect: 5_000,
        min_interval: 30_000,
        max_retry: 120_000,
        max_quiet_wait: 60_000,
        repeat: Some(600_000),
    }
}

fn machine_with(orgs: &[&str], now_ms: u64) -> SharedOrgRotationRetry {
    let mut m = SharedOrgRotationRetry::default();
    m.set_timing(timing());
    let _ = m.apply(SharedOrgRotationEvent::Connected {
        user_id: ALICE.to_owned(),
        now_ms,
    });
    let _ = m.apply(SharedOrgRotationEvent::MembershipsUpdated {
        user_id: ALICE.to_owned(),
        active_org_ids: orgs.iter().map(|s| (*s).to_owned()).collect(),
        now_ms,
    });
    m
}

fn refusal(org: &str, group: &str, user: Option<&str>, reason: &str) -> GroupKeyRefusalRecord {
    GroupKeyRefusalRecord {
        organization_id: org.to_owned(),
        group_id: group.to_owned(),
        user_id: user.map(str::to_owned),
        reason: reason.to_owned(),
    }
}

#[test]
fn connects_waits_after_connect_and_respects_quiet_wait() {
    let m = machine_with(&[TEAM], 1_000);
    assert_eq!(m.due_at_ms_for(Some(ALICE), true, true), Some(6_000));
    assert_eq!(m.due_at_ms_for(Some(ALICE), false, true), Some(66_000));
    assert_eq!(m.next_due_org(ALICE, true, 5_999), None);
    assert_eq!(m.next_due_org(ALICE, true, 6_000), Some(TEAM.to_owned()));
    assert_eq!(m.next_due_org(ALICE, false, 65_999), None);
    assert_eq!(m.next_due_org(ALICE, false, 66_000), Some(TEAM.to_owned()));
    assert_eq!(m.due_at_ms_for(Some(ALICE), true, false), None);
    assert_eq!(m.due_at_ms_for(Some(BOB), true, true), None);
}

#[test]
fn memberships_before_connect_arm_once_connected() {
    let mut m = SharedOrgRotationRetry::default();
    m.set_timing(timing());
    let _ = m.apply(SharedOrgRotationEvent::MembershipsUpdated {
        user_id: ALICE.to_owned(),
        active_org_ids: vec![TEAM.to_owned()],
        now_ms: 100,
    });
    assert_eq!(m.due_at_ms_for(Some(ALICE), true, true), None);
    let _ = m.apply(SharedOrgRotationEvent::Connected {
        user_id: ALICE.to_owned(),
        now_ms: 2_000,
    });
    assert_eq!(m.due_at_ms_for(Some(ALICE), true, true), Some(7_000));
}

#[test]
fn checked_sets_repeat_and_min_interval_while_skipped_has_zero_pause() {
    let mut m = machine_with(&[TEAM], 0);
    let _ = m.apply(SharedOrgRotationEvent::Started {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        workflow_id: 1,
    });
    let _ = m.apply(SharedOrgRotationEvent::Finished {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        outcome: SharedOrgRotationOutcome::Checked {
            refusals: Vec::new(),
        },
        now_ms: 10_000,
    });
    // Repeat scheduled at 10_000 + 600_000 = 610_000.
    assert_eq!(m.due_at_ms_for(Some(ALICE), true, true), Some(610_000));

    // CheckWanted respects min_interval_ms after Checked (10_000 + 30_000 = 40_000).
    let _ = m.apply(SharedOrgRotationEvent::CheckWanted {
        organization_id: Some(TEAM.to_owned()),
        now_ms: 15_000,
    });
    assert_eq!(m.due_at_ms_for(Some(ALICE), true, true), Some(40_000));

    // Skipped has zero pause, so a CheckWanted runs immediately.
    let _ = m.apply(SharedOrgRotationEvent::Started {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        workflow_id: 2,
    });
    let _ = m.apply(SharedOrgRotationEvent::Finished {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        outcome: SharedOrgRotationOutcome::Skipped,
        now_ms: 50_000,
    });
    let _ = m.apply(SharedOrgRotationEvent::CheckWanted {
        organization_id: Some(TEAM.to_owned()),
        now_ms: 51_000,
    });
    assert_eq!(m.next_due_org(ALICE, true, 51_000), Some(TEAM.to_owned()));
}

#[test]
fn failures_back_off_exponentially_up_to_max_retry_and_reset_on_success() {
    let mut m = machine_with(&[TEAM], 0);
    let expected_waits = [30_000_u64, 60_000, 120_000, 120_000];
    let mut now = 10_000;
    for wait in expected_waits {
        let _ = m.apply(SharedOrgRotationEvent::Started {
            user_id: ALICE.to_owned(),
            organization_id: TEAM.to_owned(),
            workflow_id: 1,
        });
        let _ = m.apply(SharedOrgRotationEvent::Finished {
            user_id: ALICE.to_owned(),
            organization_id: TEAM.to_owned(),
            outcome: SharedOrgRotationOutcome::Failed,
            now_ms: now,
        });
        assert_eq!(m.due_at_ms_for(Some(ALICE), true, true), Some(now + wait));
        now += wait;
    }

    // Success resets failure count back to 0.
    let _ = m.apply(SharedOrgRotationEvent::Started {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        workflow_id: 9,
    });
    let _ = m.apply(SharedOrgRotationEvent::Finished {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        outcome: SharedOrgRotationOutcome::Checked {
            refusals: Vec::new(),
        },
        now_ms: now,
    });
    let _ = m.apply(SharedOrgRotationEvent::Started {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        workflow_id: 10,
    });
    let _ = m.apply(SharedOrgRotationEvent::Finished {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        outcome: SharedOrgRotationOutcome::Failed,
        now_ms: now + 100,
    });
    assert_eq!(
        m.due_at_ms_for(Some(ALICE), true, true),
        Some(now + 100 + 30_000)
    );
}

#[test]
fn continue_yields_one_ms_prioritizes_active_org_and_caps_at_128_runs() {
    let mut m = machine_with(&[CLUB, TEAM], 0);
    let kept = vec![refusal(TEAM, "g1", Some("carol"), "no")];

    // Seed an existing refusal on TEAM so we verify continue + cap preserve it.
    let _ = m.apply(SharedOrgRotationEvent::Started {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        workflow_id: 1,
    });
    let fx = m.apply(SharedOrgRotationEvent::Finished {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        outcome: SharedOrgRotationOutcome::Checked {
            refusals: kept.clone(),
        },
        now_ms: 5_000,
    });
    assert!(fx.refusals_changed);

    // Trigger a continuing look on TEAM while CLUB is also due.
    let _ = m.apply(SharedOrgRotationEvent::CheckWanted {
        organization_id: Some(TEAM.to_owned()),
        now_ms: 40_000,
    });
    for run in 0..MAX_SHARED_KEY_LOOK_RUNS {
        let now = 40_000 + u64::from(run) * 2;
        if run > 0 {
            // Continuing TEAM must yield 1ms before resuming and run ahead of CLUB.
            assert_eq!(m.next_due_org(ALICE, false, now - 2), None);
            assert_eq!(m.next_due_org(ALICE, false, now - 1), Some(TEAM.to_owned()));
        }
        let _ = m.apply(SharedOrgRotationEvent::Started {
            user_id: ALICE.to_owned(),
            organization_id: TEAM.to_owned(),
            workflow_id: u64::from(run) + 10,
        });
        let fx = m.apply(SharedOrgRotationEvent::Finished {
            user_id: ALICE.to_owned(),
            organization_id: TEAM.to_owned(),
            outcome: SharedOrgRotationOutcome::Continue,
            now_ms: now,
        });
        assert!(!fx.refusals_changed);
    }

    // After 128 runs, TEAM stops continuing, keeps its refusals, and CLUB runs next.
    assert_eq!(m.refusals(), kept);
    assert_eq!(
        m.next_due_org(
            ALICE,
            true,
            40_000 + u64::from(MAX_SHARED_KEY_LOOK_RUNS) * 2
        ),
        Some(CLUB.to_owned())
    );
}

#[test]
fn refusals_sort_deterministically_dedup_and_clear_on_leave_pause_or_switch() {
    let mut m = machine_with(&[TEAM, CLUB], 0);
    let r_team = refusal(TEAM, "g1", Some("carol"), "no");
    let r_club = refusal(CLUB, "g1", Some("carol"), "no");

    let _ = m.apply(SharedOrgRotationEvent::Started {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        workflow_id: 1,
    });
    let fx1 = m.apply(SharedOrgRotationEvent::Finished {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        outcome: SharedOrgRotationOutcome::Checked {
            refusals: vec![r_team.clone()],
        },
        now_ms: 5_000,
    });
    assert!(fx1.refusals_changed);

    let _ = m.apply(SharedOrgRotationEvent::Started {
        user_id: ALICE.to_owned(),
        organization_id: CLUB.to_owned(),
        workflow_id: 2,
    });
    let fx2 = m.apply(SharedOrgRotationEvent::Finished {
        user_id: ALICE.to_owned(),
        organization_id: CLUB.to_owned(),
        outcome: SharedOrgRotationOutcome::Checked {
            refusals: vec![r_club.clone()],
        },
        now_ms: 6_000,
    });
    assert!(fx2.refusals_changed);
    // CLUB sorts before TEAM.
    assert_eq!(m.refusals(), vec![r_club.clone(), r_team.clone()]);

    // Repeating identical refusals reports refusals_changed = false.
    let _ = m.apply(SharedOrgRotationEvent::Started {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        workflow_id: 3,
    });
    let fx_same = m.apply(SharedOrgRotationEvent::Finished {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        outcome: SharedOrgRotationOutcome::Checked {
            refusals: vec![r_team],
        },
        now_ms: 7_000,
    });
    assert!(!fx_same.refusals_changed);

    // Leaving/pausing TEAM while it is running drops its workflow and clears its refusals.
    let _ = m.apply(SharedOrgRotationEvent::Started {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        workflow_id: 42,
    });
    let fx_left = m.apply(SharedOrgRotationEvent::MembershipsUpdated {
        user_id: ALICE.to_owned(),
        active_org_ids: vec![CLUB.to_owned()],
        now_ms: 8_000,
    });
    assert!(fx_left.refusals_changed);
    assert_eq!(fx_left.drop_workflow_id, Some(42));
    assert_eq!(m.in_flight_workflow_id(), None);
    assert_eq!(m.refusals(), vec![r_club]);

    // Switching users clears all remaining refusals.
    let fx_switch = m.apply(SharedOrgRotationEvent::Connected {
        user_id: BOB.to_owned(),
        now_ms: 9_000,
    });
    assert!(fx_switch.refusals_changed);
    assert_eq!(m.refusals(), Vec::new());
}

#[test]
fn handed_to_carries_same_user_refusals_and_resets_other_user() {
    let mut m = machine_with(&[TEAM], 0);
    let r = refusal(TEAM, "g1", None, "blocked");
    let _ = m.apply(SharedOrgRotationEvent::Started {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        workflow_id: 1,
    });
    let _ = m.apply(SharedOrgRotationEvent::Finished {
        user_id: ALICE.to_owned(),
        organization_id: TEAM.to_owned(),
        outcome: SharedOrgRotationOutcome::Checked {
            refusals: vec![r.clone()],
        },
        now_ms: 5_000,
    });

    let mut same = m.handed_to(ALICE);
    assert_eq!(same.refusals(), vec![r]);
    assert_eq!(same.due_at_ms_for(Some(ALICE), true, true), None); // disconnected until new WS ack

    let other = same.handed_to(BOB);
    assert_eq!(other.refusals(), Vec::new());
    assert_eq!(other.timing(), timing());
}
