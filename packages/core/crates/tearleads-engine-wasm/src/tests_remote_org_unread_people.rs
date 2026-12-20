//! Unread-people aggregation and lane-fallback tests for remote org container mutations.

use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::mutations::check_unread_people_of_folders;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;

use super::*;

/// The page leaves out whoever only a folder below is shared with.
#[test]
fn people_whom_the_page_left_out_come_from_the_lane() {
    let mut shared = Shared::new();
    let projection = shared.projection.clone();
    let change = json!({ "claimToken": "0123456789abcdef", "userTargets": [] });
    let asked = shared.groups.ask_container("rekey", &projection, &change);
    assert!(first_http(&asked).2.ends_with("/rekey"));
}

/// More than `MAX_ROUNDS_OF_UNREAD` (4) omitted direct-share recipients across separate
/// folders are aggregated in a single `PeopleUnread` batch.
#[test]
fn five_omitted_people_across_subfolders_are_collected_at_once() {
    let groups = Groups::new();
    let actor = live_actor(&groups.fx.alice, ORG_ID);
    let ids = ["u-o1", "u-o2", "u-o3", "u-o4", "u-o5"];
    let folders: Vec<Value> = ids
        .iter()
        .enumerate()
        .map(|(i, uid)| {
            let target = LiveActor::new(0x40 + u8::try_from(i).unwrap(), ORG_ID, uid, "d").target;
            let recipient = ContainerShareRecipient::User {
                target: &target,
                access_level: "read",
            };
            groups.shared_to(&recipient, &actor)
        })
        .collect();
    let checkpoints = RecipientCheckpoints::load(&mut HostStoragePort::new(&groups.host)).unwrap();
    let targets = tearleads_core::canonical::StringMap::from([(USER_ID.to_owned(), actor.target)]);
    let err =
        check_unread_people_of_folders(&folders, USER_ID, &targets, &checkpoints).unwrap_err();
    let SyncError::PeopleUnread(people) = err else {
        panic!("expected PeopleUnread, got {err:?}");
    };
    assert_eq!(people.len(), 5, "{people:?}");
    for uid in ids {
        assert!(people.contains_key(uid), "missing {uid} in {people:?}");
    }
}
