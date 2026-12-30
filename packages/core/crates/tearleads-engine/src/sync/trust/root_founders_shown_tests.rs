//! Which answers of the server hide folders from the user.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::containers::list_all_containers;
use tearleads_client::repos::refused_roots::without_refused_roots;
use tearleads_core::keying::KeyingVerificationCode;

use crate::sync::tests::sync_container_stale_projection_helpers::assert_refused;
use crate::test_support::seed_container;

use super::{CLUB, Device, FAILURES, NOTES, ORG_ID, OTHER_ORG, PLANS, Policies, WORK};

impl Device {
    /// The server lists a folder. Nothing about it is verified.
    fn list(&mut self, organization_id: &str, id: &str, parent_id: Option<&str>) {
        seed_container(
            &mut self.db,
            id,
            organization_id,
            parent_id,
            parent_id.is_none(),
        );
    }

    fn shown(&mut self) -> Vec<String> {
        let all = list_all_containers(&mut self.db).unwrap();
        let shown = without_refused_roots(&mut self.db, all).unwrap();
        let mut ids: Vec<String> = shown.into_iter().map(|it| it.id).collect();
        ids.sort_unstable();
        ids
    }
}

/// Only a signed contradiction hides a folder, not an answer that is missing.
#[test]
fn a_policy_that_cannot_be_read_hides_no_folder() {
    let accounts = ["organization_two_factor_required", "account_suspended"];
    let accounts = accounts.map(Policies::Forbidden);
    for policies in FAILURES.into_iter().chain(accounts) {
        let mut device = Device::new("founder-shown-unread");
        device.list(ORG_ID, WORK, None);
        device.list(ORG_ID, NOTES, Some(WORK));
        let work = device.root_by(&device.carol, ORG_ID, WORK);
        let _ = device.read(&[&work], policies).unwrap_err();
        assert!(!device.knows(ORG_ID, WORK), "{policies:?}");
        assert_eq!(device.shown(), [NOTES, WORK], "{policies:?}");
    }
}

/// The policy is false and not the folder, so nothing is known about the root.
#[test]
fn a_policy_that_does_not_verify_hides_no_folder() {
    let mut device = Device::new("founder-shown-false");
    let path = |id: &str| format!("/principals/organization/{id}/policy");
    let theirs = device.server.policies[&path(OTHER_ORG)].clone();
    let _ = device.server.policies.insert(path(ORG_ID), theirs);
    device.list(ORG_ID, WORK, None);
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    let _ = device.read(&[&work], Policies::Served).unwrap_err();
    assert!(device.incidents() > 0);
    assert_eq!(device.shown(), [WORK]);
}

/// Sync reads a folder whether it is shown or not, and that is all it takes.
#[test]
fn a_true_folder_next_to_a_refused_root_appears_once_sync_has_read_it() {
    let mut device = Device::new("founder-shown-later");
    device.list(ORG_ID, PLANS, None);
    device.list(ORG_ID, WORK, Some(PLANS));
    device.list(OTHER_ORG, CLUB, None);
    let made_up = device.root_by(&device.eve, ORG_ID, PLANS);
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    assert_eq!(device.shown(), [CLUB, PLANS, WORK]);

    let read = device.read(&[&made_up], Policies::Served);
    assert_refused("made up", read, KeyingVerificationCode::SignerMismatch);
    assert_eq!(device.shown(), [CLUB]);
    device.read(&[&work, &made_up], Policies::Served).unwrap();
    assert_eq!(device.shown(), [CLUB, WORK]);
}
