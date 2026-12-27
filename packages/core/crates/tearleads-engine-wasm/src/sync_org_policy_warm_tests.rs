//! Unit tests for the active-organization background policy warmer state machine.

use super::*;

#[test]
fn org_policy_warm_state_machine_transitions() {
    let due = OrgPolicyWarmStatus::Idle.next(OrgPolicyWarmEvent::Changed);
    assert_eq!(due, OrgPolicyWarmStatus::Due);
    assert_eq!(due.due_at_ms(), Some(0));

    let warming = due.next(OrgPolicyWarmEvent::Started { pass: 1 });
    assert_eq!(
        warming,
        OrgPolicyWarmStatus::Warming {
            pass: 1,
            again: false
        }
    );
    assert_eq!(warming.due_at_ms(), None);

    // Stale pass events are ignored.
    assert_eq!(
        warming.next(OrgPolicyWarmEvent::Interrupted { pass: 99 }),
        warming
    );
    assert_eq!(
        warming.next(OrgPolicyWarmEvent::Finished {
            pass: 99,
            retry_at_ms: None,
            attempts: 0,
        }),
        warming
    );

    // Change during warming queues one follow-up pass upon finish.
    let again = warming.next(OrgPolicyWarmEvent::Changed);
    assert_eq!(
        again,
        OrgPolicyWarmStatus::Warming {
            pass: 1,
            again: true
        }
    );
    assert_eq!(
        again.next(OrgPolicyWarmEvent::Finished {
            pass: 1,
            retry_at_ms: Some(12_000),
            attempts: 1,
        }),
        OrgPolicyWarmStatus::Due
    );

    // Clean finish settles to Idle; retry finish transitions to Resting.
    assert_eq!(
        warming.next(OrgPolicyWarmEvent::Finished {
            pass: 1,
            retry_at_ms: None,
            attempts: 0,
        }),
        OrgPolicyWarmStatus::Idle
    );
    let resting = warming.next(OrgPolicyWarmEvent::Finished {
        pass: 1,
        retry_at_ms: Some(10_000),
        attempts: 1,
    });
    assert_eq!(
        resting,
        OrgPolicyWarmStatus::Resting {
            retry_at_ms: 10_000,
            attempts: 1
        }
    );
    assert_eq!(resting.due_at_ms(), Some(10_000));
    assert_eq!(
        resting.next(OrgPolicyWarmEvent::Changed),
        OrgPolicyWarmStatus::Due
    );
    assert_eq!(
        resting.next(OrgPolicyWarmEvent::Cleared),
        OrgPolicyWarmStatus::Idle
    );
    assert_eq!(
        warming.next(OrgPolicyWarmEvent::Interrupted { pass: 1 }),
        OrgPolicyWarmStatus::Due
    );
}

#[test]
fn warmer_controller_backoff_and_org_switch() {
    let mut warmer = ActiveOrgPolicyWarmer::default();
    warmer.want("org-a");
    assert_eq!(warmer.next_due(|_| true), Some(("org-a", 0)));

    let pass1 = warmer.start();
    warmer.finish("org-a", pass1, &PolicyWarmOutcome::Retry, 1_000);
    assert_eq!(warmer.next_due(|_| true), Some(("org-a", 11_000)));

    // Switching target clears settlement and resets to Due immediately.
    warmer.want("org-b");
    assert_eq!(warmer.next_due(|_| true), Some(("org-b", 0)));

    // Stale pass from org-a cannot finish org-b.
    let pass2 = warmer.start();
    warmer.finish(
        "org-a",
        pass1,
        &PolicyWarmOutcome::Settled {
            org_state_hash: Some("h1".to_owned()),
            want_group_names: false,
        },
        2_000,
    );
    assert_eq!(
        warmer.status,
        OrgPolicyWarmStatus::Warming {
            pass: pass2,
            again: false
        }
    );

    warmer.finish(
        "org-b",
        pass2,
        &PolicyWarmOutcome::Settled {
            org_state_hash: Some("h2".to_owned()),
            want_group_names: false,
        },
        2_000,
    );
    assert_eq!(warmer.next_due(|_| true), None);
    assert!(warmer.is_settled("org-b", "h2"));
    assert!(!warmer.is_settled("org-b", "h3"));
}
