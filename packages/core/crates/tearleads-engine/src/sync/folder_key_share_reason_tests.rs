//! What a share makes of the reason why the folder got no key.
#![allow(clippy::expect_used, clippy::panic)]

use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::super::recipient_checkpoints::Recipient;
use super::super::super::step_projection_checkpoints::keying_incident_code;
use super::super::super::{OwnDeviceFault, SyncError};
use super::{FolderForShare, without_a_key};

const FOLDER: &str = "folder-1";

fn answered(status: u16) -> SyncError {
    SyncError::HttpStatus {
        status,
        code: None,
        message: "refused".to_owned(),
        retry_after_ms: None,
        body: None,
    }
}

fn removed() -> SyncError {
    SyncError::OwnDevice(OwnDeviceFault::Removed {
        user_id: "alice".to_owned(),
    })
}

fn rolled_back() -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::Rollback,
        "Bob's devices are from before",
    ))
}

/// What the server said that this device refuses, and the code of its incident.
fn refused() -> [(SyncError, &'static str); 5] {
    let bobs = || "user_device_chain:bob".to_owned();
    [
        (rolled_back(), "rollback"),
        (
            SyncError::Repo(RepoError::RollbackDetected {
                scope: bobs(),
                stored_version: 2,
                candidate_version: 1,
            }),
            "rollback",
        ),
        (
            SyncError::Repo(RepoError::EquivocationDetected {
                scope: bobs(),
                detail: "another history".to_owned(),
            }),
            "equivocation",
        ),
        (
            SyncError::Repo(RepoError::OwnershipMismatch {
                scope: "principal_policy:group/team".to_owned(),
                expected_org: "org-1".to_owned(),
                actual_org: "org-2".to_owned(),
            }),
            "unauthorized",
        ),
        (
            SyncError::Repo(RepoError::FalseGroupPolicy {
                organization_id: "org-1".to_owned(),
                group_id: "team".to_owned(),
            }),
            "unauthorized",
        ),
    ]
}

/// Trying again later may give the folder its key.
fn passing() -> Vec<SyncError> {
    let mut passing = Vec::from([408, 409, 429, 500, 503].map(answered));
    passing.extend([
        SyncError::Port(PortError::Network("offline".to_owned())),
        SyncError::RecipientBehind(Recipient::User("bob".to_owned())),
        SyncError::ContainerKekRepairRequired {
            container_id: FOLDER.to_owned(),
        },
    ]);
    passing
}

/// It does not, or the reason says more than that.
fn lasting() -> Vec<SyncError> {
    let mut lasting = Vec::from([401, 402, 403, 404, 422].map(answered));
    lasting.extend([
        SyncError::TwoFactorRequired {
            code: "two_factor_required".to_owned(),
            message: "a code is needed".to_owned(),
            retry_after_ms: None,
        },
        SyncError::AccountSuspended("suspended".to_owned()),
        SyncError::OwnDevice(OwnDeviceFault::NotEnrolled),
        SyncError::ContainerKekRepairInaccessible {
            container_id: FOLDER.to_owned(),
        },
        SyncError::protocol("not what was asked for"),
        #[cfg(feature = "billing")]
        SyncError::PaymentRequired {
            organization_id: Some("org-1".to_owned()),
            message: "pay first".to_owned(),
        },
    ]);
    lasting
}

#[test]
fn only_a_passing_reason_is_told_as_a_missing_key() {
    for reason in passing() {
        let why = format!("{reason:?}");
        match without_a_key(FOLDER, false, reason) {
            Err(SyncError::FolderKeyNotRenewed {
                container_id,
                reason,
            }) => assert_eq!(
                (container_id.as_str(), format!("{reason:?}")),
                (FOLDER, why)
            ),
            other => panic!("{why}: {other:?}"),
        }
    }
    for reason in lasting().into_iter().chain([removed()]) {
        let why = format!("{reason:?}");
        let told = without_a_key(FOLDER, false, reason).expect_err(&why);
        assert_eq!(format!("{told:?}"), why);
    }
}

/// It goes on with the old key.
#[test]
fn less_access_waits_for_no_key_unless_this_device_was_removed() {
    for reason in passing().into_iter().chain(lasting()) {
        let why = format!("{reason:?}");
        let goes_on = without_a_key(FOLDER, true, reason);
        let silently = matches!(goes_on, Ok(FolderForShare::AsGiven { refusal: None }));
        assert!(silently, "{why}: {goes_on:?}");
    }
    let stops = without_a_key(FOLDER, true, removed());
    let is_removed = matches!(
        stops,
        Err(SyncError::OwnDevice(OwnDeviceFault::Removed { .. }))
    );
    assert!(is_removed, "{stops:?}");
}

/// Whoever shares the folder can record it, for more access and for less.
#[test]
fn what_this_device_refused_is_handed_on_with_its_code() {
    for (reason, code) in refused() {
        let why = format!("{reason:?}");
        let told = without_a_key(FOLDER, false, reason).expect_err(&why);
        assert_eq!(keying_incident_code(&told), Some(code), "{why}");
    }
    for (reason, code) in refused() {
        let why = format!("{reason:?}");
        let Ok(FolderForShare::AsGiven {
            refusal: Some(told),
        }) = without_a_key(FOLDER, true, reason)
        else {
            panic!("{why}: not told");
        };
        assert_eq!(keying_incident_code(&told), Some(code), "{why}");
    }
}
