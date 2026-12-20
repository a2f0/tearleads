//! When the roles of listed folders let a refresh of the roots end.

use std::collections::BTreeSet;

use crate::sync_root_refresh::{
    RootListingRefreshEvent, RootListingRefreshState, transition_root_listing_refresh,
};

const NOW: &str = "2026-12-19T00:00:00.000Z";

/// A refresh that listed the root and now lists its children, of which the
/// listing calls `claimed` system folders.
fn listed_children(confirm: bool, claimed: &[&str]) -> RootListingRefreshState {
    let root = || BTreeSet::from(["root".to_owned()]);
    let events = [
        RootListingRefreshEvent::BeginRefresh {
            refresh_epoch: 1,
            known_root_ids: root(),
            confirm_child_listing: confirm,
            include_child_listing: true,
            organization_id: None,
        },
        RootListingRefreshEvent::ParentLaneSucceeded {
            parent_id: None,
            lane_refresh_epoch: 1,
            root_ids: root(),
            unproven_role_ids: BTreeSet::new(),
            confirmed_at: NOW.to_owned(),
        },
        RootListingRefreshEvent::ParentLaneSucceeded {
            parent_id: Some("root".to_owned()),
            lane_refresh_epoch: 1,
            root_ids: BTreeSet::new(),
            unproven_role_ids: claimed.iter().map(|id| (*id).to_owned()).collect(),
            confirmed_at: NOW.to_owned(),
        },
    ];
    events.into_iter().fold(
        RootListingRefreshState::Idle,
        transition_root_listing_refresh,
    )
}

fn check_role(
    state: RootListingRefreshState,
    container_id: &str,
    is_settled: bool,
) -> RootListingRefreshState {
    let event = RootListingRefreshEvent::RoleChecked {
        container_id: container_id.to_owned(),
        is_settled,
        confirmed_at: NOW.to_owned(),
    };
    transition_root_listing_refresh(state, event)
}

#[test]
fn a_child_listing_is_confirmed_once_every_listed_role_is_checked() {
    assert!(listed_children(true, &[]).is_confirmed());
    let state = listed_children(true, &["trash", "contacts"]);
    assert!(state.is_refresh_in_progress());
    let state = check_role(state, "trash", true);
    assert!(state.is_refresh_in_progress(), "contacts is still open");
    let state = check_role(state, "another", false);
    assert!(state.is_refresh_in_progress(), "nobody waits for it");
    assert!(check_role(state, "contacts", true).is_confirmed());
}

#[test]
fn a_role_that_cannot_be_checked_leaves_the_listing_unconfirmed() {
    let state = check_role(listed_children(true, &["trash"]), "trash", false);
    assert!(!state.is_confirmed());
    assert!(!state.is_refresh_in_progress());
}

#[test]
fn a_refresh_ends_when_its_open_roles_cannot_be_asked_for() {
    let cut_off =
        |state| transition_root_listing_refresh(state, RootListingRefreshEvent::RolesOutOfReach);
    let state = cut_off(listed_children(true, &["trash"]));
    assert!(!state.is_confirmed());
    assert!(!state.is_refresh_in_progress());

    let begin = RootListingRefreshEvent::BeginRefresh {
        refresh_epoch: 1,
        known_root_ids: BTreeSet::from(["root".to_owned()]),
        confirm_child_listing: true,
        include_child_listing: true,
        organization_id: None,
    };
    let listing = transition_root_listing_refresh(RootListingRefreshState::Idle, begin);
    assert_eq!(cut_off(listing.clone()), listing, "no role is open yet");
}

/// The answers for the root and its children arrive in any order.
#[test]
fn a_child_listing_that_fails_first_leaves_the_refresh_unconfirmed() {
    let root = || BTreeSet::from(["root".to_owned()]);
    let events = [
        RootListingRefreshEvent::BeginRefresh {
            refresh_epoch: 1,
            known_root_ids: root(),
            confirm_child_listing: true,
            include_child_listing: true,
            organization_id: None,
        },
        RootListingRefreshEvent::ParentLaneFailed {
            parent_id: Some("root".to_owned()),
            lane_refresh_epoch: 1,
        },
        RootListingRefreshEvent::ParentLaneSucceeded {
            parent_id: None,
            lane_refresh_epoch: 1,
            root_ids: root(),
            unproven_role_ids: BTreeSet::new(),
            confirmed_at: NOW.to_owned(),
        },
    ];
    let state = events.into_iter().fold(
        RootListingRefreshState::Idle,
        transition_root_listing_refresh,
    );
    assert!(!state.is_confirmed());
    assert!(!state.is_refresh_in_progress());
}

/// A role can also be found unreadable before the root answers.
#[test]
fn a_role_that_fails_before_the_root_answers_leaves_the_refresh_unconfirmed() {
    let root = || BTreeSet::from(["root".to_owned()]);
    let listed = |parent_id: Option<String>, unproven_role_ids| {
        RootListingRefreshEvent::ParentLaneSucceeded {
            parent_id,
            lane_refresh_epoch: 1,
            root_ids: root(),
            unproven_role_ids,
            confirmed_at: NOW.to_owned(),
        }
    };
    let begin = RootListingRefreshEvent::BeginRefresh {
        refresh_epoch: 1,
        known_root_ids: root(),
        confirm_child_listing: true,
        include_child_listing: true,
        organization_id: None,
    };
    let trash = BTreeSet::from(["trash".to_owned()]);
    let state = [begin, listed(Some("root".to_owned()), trash)]
        .into_iter()
        .fold(
            RootListingRefreshState::Idle,
            transition_root_listing_refresh,
        );
    let state = check_role(state, "trash", false);
    assert!(state.is_refresh_in_progress(), "the root is still awaited");
    let state = transition_root_listing_refresh(state, listed(None, BTreeSet::new()));
    assert!(!state.is_confirmed());
    assert!(!state.is_refresh_in_progress());
}

/// The folders under another organization's root can be listed before the answer
/// that tells which roots count.
#[test]
fn a_role_under_another_root_counts_for_nothing() {
    for is_found_unreadable in [false, true] {
        let set = |id: &str| BTreeSet::from([id.to_owned()]);
        let listed = |parent_id: Option<&str>, root_ids, unproven_role_ids| {
            RootListingRefreshEvent::ParentLaneSucceeded {
                parent_id: parent_id.map(str::to_owned),
                lane_refresh_epoch: 1,
                root_ids,
                unproven_role_ids,
                confirmed_at: NOW.to_owned(),
            }
        };
        let begin = RootListingRefreshEvent::BeginRefresh {
            refresh_epoch: 1,
            known_root_ids: set("root"),
            confirm_child_listing: true,
            include_child_listing: true,
            organization_id: None,
        };
        let others = listed(Some("other-root"), BTreeSet::new(), set("other-trash"));
        let mut state = [begin, others].into_iter().fold(
            RootListingRefreshState::Idle,
            transition_root_listing_refresh,
        );
        if is_found_unreadable {
            state = check_role(state, "other-trash", false);
        }
        let own = listed(Some("root"), BTreeSet::new(), set("trash"));
        let state = [own, listed(None, set("root"), BTreeSet::new())]
            .into_iter()
            .fold(state, transition_root_listing_refresh);
        assert!(state.is_refresh_in_progress(), "its own role is still open");
        assert!(check_role(state, "trash", true).is_confirmed());
    }
}

#[test]
fn a_role_in_another_folder_does_not_hold_the_listing_open() {
    let root_listed = listed_children(true, &["trash"]);
    let nested = RootListingRefreshEvent::ParentLaneSucceeded {
        parent_id: Some("projects".to_owned()),
        lane_refresh_epoch: 1,
        root_ids: BTreeSet::new(),
        unproven_role_ids: BTreeSet::from(["pretender".to_owned()]),
        confirmed_at: NOW.to_owned(),
    };
    let state = transition_root_listing_refresh(root_listed, nested);
    assert!(state.is_refresh_in_progress());
    assert!(check_role(state, "trash", true).is_confirmed());
}

#[test]
fn a_refresh_that_confirms_no_children_waits_for_no_role() {
    assert!(listed_children(false, &["trash"]).is_confirmed());
}
