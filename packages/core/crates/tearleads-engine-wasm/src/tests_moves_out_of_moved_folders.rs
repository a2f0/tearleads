//! What the user takes out of a folder leaves it on the server before the folder goes to
//! where others can read it. That must hold as well when the first of the two moves fails.

use super::*;

#[test]
fn a_folder_is_not_moved_on_before_what_was_taken_out_of_it_has_left() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, INNER, Some(ROOT_ID), "Inner", None);
    let _ = device.sync();
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);

    device.move_folder_to(OUTER, ARCHIVE);
    device.move_folder_to(INNER, ARCHIVE);
    let order = device.changes_in_order();
    // The third one has nothing to do with the first, so it does not wait.
    let expected = [(INNER, ARCHIVE), (CTR_ID, ARCHIVE), (OUTER, ARCHIVE)];
    assert_eq!(order, pairs(&expected));
}

#[test]
fn nor_is_a_folder_further_up_that_was_left_by_two_moves() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, INNER, Some(ROOT_ID), "Inner", None);
    let _ = device.sync();
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);
    // Not before, since the keys that the server gave for that move say that Outer is in Root.
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, OUTER, Some(INNER), "Outer", None);

    // On this device Shared is in neither of them any more.
    device.move_folder_to(OUTER, ROOT_ID);
    device.move_folder_to(INNER, ARCHIVE);
    let order = device.changes_in_order();
    let expected = [(CTR_ID, ARCHIVE), (OUTER, ROOT_ID), (INNER, ARCHIVE)];
    assert_eq!(order, pairs(&expected));
}

#[test]
fn nor_while_the_new_folder_for_what_leaves_it_cannot_be_created() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let _ = device.sync();
    let new = device.create_folder_in(ROOT_ID);
    assert_eq!(device.sync(), ["create folder"]);

    device.move_folder_to(CTR_ID, &new);
    device.move_folder_to(OUTER, ARCHIVE);
    let next = device.next_change().unwrap();
    assert_eq!((next.0, next.1), (LocalIntentLane::ContainerCreate, new));
}

/// The folder that fails has nothing to do with them. If they waited because of it, the last
/// two moves would wait for the two before them, and these for the last two.
#[test]
fn folders_that_exchange_what_is_in_them_do_not_wait_for_a_folder_that_always_fails() {
    let mut device = Device::with_outer_and_inner();
    let first = "20000000-0000-4000-8000-00000000007a";
    let second = "20000000-0000-4000-8000-00000000007b";
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, first, Some(OUTER), "First", None);
    upsert_synced_ctr(host, state, second, Some(INNER), "Second", None);
    let _ = device.sync();
    let new = device.create_folder_in(ROOT_ID);
    assert_eq!(device.sync(), ["create folder"]);

    device.move_folder_to(first, INNER);
    device.move_folder_to(second, OUTER);
    device.move_folder_to(OUTER, ARCHIVE);
    device.move_folder_to(INNER, ARCHIVE);
    let order = device.changes_in_order();
    let expected = [
        (OUTER, ARCHIVE),
        (second, OUTER),
        (INNER, ARCHIVE),
        (first, INNER),
        (new.as_str(), ROOT_ID),
    ];
    assert_eq!(order, pairs(&expected));
}
