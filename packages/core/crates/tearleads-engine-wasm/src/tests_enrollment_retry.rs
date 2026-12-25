#![allow(clippy::panic)]

use tearleads_engine::auth::device_enrollment::RootKeyMaterial;
use zeroize::Zeroizing;

use super::*;

fn open(now_ms: u64) -> EnrollmentRetryEvent {
    EnrollmentRetryEvent::SignedIn(SignInEnrollment::Open {
        enrollment: Box::new(OpenEnrollment {
            user_id: "u-1".to_owned(),
            root_keys: RootKeyMaterial {
                signing_public_key: Vec::new(),
                signing_secret_key: Zeroizing::default(),
                recovery_public_key: Vec::new(),
                recovery_secret_key: Zeroizing::default(),
            },
            descriptor: None,
        }),
        now_ms,
    })
}

/// Fails the try in flight or the one that is due, and returns how long it waits then.
fn fail(retry: &mut EnrollmentRetry, failure: RenewalFailure) -> Option<u64> {
    retry.apply(EnrollmentRetryEvent::Started { workflow_id: 7 });
    assert_eq!(retry.in_flight_workflow_id(), Some(7));
    retry.apply(EnrollmentRetryEvent::Failed {
        failure,
        now_ms: 1_000,
    });
    retry.due_at_ms().map(|at_ms| at_ms - 1_000)
}

#[test]
fn temporary_failures_are_repeated_without_end_and_ever_more_rarely() {
    let mut retry = EnrollmentRetry::Idle;
    retry.apply(open(1_000));
    assert_eq!(retry.due_at_ms(), Some(6_000));
    let waits: Vec<_> = (0..9)
        .map(|_| fail(&mut retry, RenewalFailure::Temporary).unwrap_or_default() / 1_000)
        .collect();
    assert_eq!(waits, [10, 20, 40, 80, 160, 320, 600, 600, 600]);
}

#[test]
fn other_failures_end_the_tries() {
    let mut retry = EnrollmentRetry::Idle;
    retry.apply(open(0));
    assert_eq!(fail(&mut retry, RenewalFailure::Unclear), Some(10_000));
    assert_eq!(fail(&mut retry, RenewalFailure::Unclear), Some(20_000));
    assert_eq!(fail(&mut retry, RenewalFailure::Unclear), None);

    retry.apply(open(0));
    assert_eq!(fail(&mut retry, RenewalFailure::Final), None);
}

#[test]
fn another_sign_in_takes_the_place_of_an_open_enrollment() {
    for ended in [SignInEnrollment::Settled, SignInEnrollment::Refused] {
        let mut retry = EnrollmentRetry::Idle;
        retry.apply(open(0));
        retry.apply(EnrollmentRetryEvent::SignedIn(ended));
        assert!(matches!(retry, EnrollmentRetry::Idle));
    }
}
