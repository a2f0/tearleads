//! Answers about a policy that the user is told of and that refuse no folder.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_client::sync::attention::SyncRefusalCode;

use crate::sync::SyncError;
use crate::sync::transport::coordinator_types::classify_sync_error;

use super::{CLUB, Device, ORG_ID, OTHER_ORG, Policies, WORK};

/// The user can do something about this one, so the folder does not wait in silence.
#[test]
fn a_folder_says_that_its_organization_wants_two_factors() {
    let mut device = Device::new("founder-two-factors");
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    let own = device.root_by(&device.alice, OTHER_ORG, CLUB);
    let policies = Policies::Forbidden("organization_two_factor_required");
    let err = device.read(&[&work, &own], policies).unwrap_err();
    let told = Some(SyncRefusalCode::TwoFactorRequired);
    assert_eq!(classify_sync_error(&err), told, "{err:?}");
    device.read(&[&own, &work], policies).unwrap();
    assert!(device.knows(OTHER_ORG, CLUB) && !device.knows(ORG_ID, WORK));
    let (writes, sent) = device.share(&work, policies);
    assert!(writes.is_empty(), "{writes:?}");
    let err = sent.result.unwrap_err();
    assert_eq!(classify_sync_error(&err), told, "{err:?}");
    assert_eq!(device.incidents(), 0);

    device.read(&[&work], Policies::Served).unwrap();
    assert!(device.knows(ORG_ID, WORK));
}

/// The same for a policy whose signer cannot be looked up. Another try may help, so
/// nothing is refused for it.
#[test]
fn a_folder_says_that_its_organization_cannot_be_checked() {
    let mut device = Device::new("founder-unusable");
    let path = format!("/principals/organization/{ORG_ID}/policy");
    let policy = device.server.policies[&path].clone();
    let broken = device.server.policies.get_mut(&path).unwrap();
    broken["currentState"]["signerUserKeyFingerprint"] = json!("a".repeat(64));
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    let own = device.root_by(&device.alice, OTHER_ORG, CLUB);
    let err = device.read(&[&work, &own], Policies::Served).unwrap_err();
    assert!(matches!(err, SyncError::Protocol(_)), "{err:?}");
    assert!(classify_sync_error(&err).is_some());
    device.read(&[&own, &work], Policies::Served).unwrap();
    assert!(device.knows(OTHER_ORG, CLUB) && !device.knows(ORG_ID, WORK));
    assert_eq!(device.incidents(), 0);

    let _ = device.server.policies.insert(path, policy);
    device.read(&[&work], Policies::Served).unwrap();
    assert!(device.knows(ORG_ID, WORK));
}

fn read_forbidden_account(name: &str, code: &'static str) -> Result<(), SyncError> {
    let mut device = Device::new(name);
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    let own = device.root_by(&device.alice, OTHER_ORG, CLUB);
    device.read(&[&own, &work], Policies::Forbidden(code))
}

#[test]
fn a_suspended_account_ends_the_batch() {
    let read = read_forbidden_account("founder-suspended", "account_suspended");
    assert!(
        matches!(read, Err(SyncError::AccountSuspended(_))),
        "{read:?}"
    );
}

#[test]
fn a_deleted_account_ends_the_batch() {
    let read = read_forbidden_account("founder-deleted", "account_deleted");
    assert!(
        matches!(read, Err(SyncError::AccountDeleted(_))),
        "{read:?}"
    );
}
