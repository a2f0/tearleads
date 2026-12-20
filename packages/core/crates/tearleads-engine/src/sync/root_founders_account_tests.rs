//! Refusals of a policy that are about the user's account, not about the folder.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_client::sync::attention::SyncRefusalCode;

use crate::sync::SyncError;
use crate::sync::coordinator_types::classify_sync_error;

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

#[test]
fn a_suspended_account_ends_the_batch() {
    let mut device = Device::new("founder-suspended");
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    let own = device.root_by(&device.alice, OTHER_ORG, CLUB);
    let read = device.read(&[&own, &work], Policies::Forbidden("account_suspended"));
    assert!(
        matches!(read, Err(SyncError::AccountSuspended(_))),
        "{read:?}"
    );
}
