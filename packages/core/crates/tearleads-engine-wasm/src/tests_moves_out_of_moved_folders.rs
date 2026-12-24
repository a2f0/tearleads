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

/// The oldest move waits for the last one, and what fails lies between them.
#[test]
fn nor_by_an_older_move_that_waited_for_a_later_one() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, INNER, Some(ROOT_ID), "Inner", None);
    let _ = device.sync();
    device.move_folder_to(OUTER, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    device.move_folder_to(INNER, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);
    let order = device.changes_in_order();
    let expected = [(INNER, ARCHIVE), (CTR_ID, ARCHIVE), (OUTER, INNER)];
    assert_eq!(order, pairs(&expected));
}

const IN_OUTER: &str = "20000000-0000-4000-8000-00000000007a";
const IN_INNER: &str = "20000000-0000-4000-8000-00000000007b";
/// The first of these has to go first, since the two folders wait for each other.
const EXCHANGE: [(&str, &str); 4] = [
    (OUTER, ARCHIVE),
    (IN_INNER, OUTER),
    (INNER, ARCHIVE),
    (IN_OUTER, INNER),
];

impl Device {
    fn with_a_folder_in_each() -> Self {
        let mut device = Self::with_outer_and_inner();
        let (host, state) = (&device.host, &mut device.state);
        upsert_synced_ctr(host, state, IN_OUTER, Some(OUTER), "First", None);
        upsert_synced_ctr(host, state, IN_INNER, Some(INNER), "Second", None);
        let _ = device.sync();
        device
    }

    /// Outer and Inner exchange what is in them, and are then both moved.
    fn exchange(&mut self) {
        self.move_folder_to(IN_OUTER, INNER);
        self.move_folder_to(IN_INNER, OUTER);
        self.move_folder_to(OUTER, ARCHIVE);
        self.move_folder_to(INNER, ARCHIVE);
    }
}

#[test]
fn an_exchange_does_not_wait_for_another_folder_that_always_fails() {
    let mut device = Device::with_a_folder_in_each();
    let new = device.create_folder_in(ROOT_ID);
    assert_eq!(device.sync(), ["create folder"]);

    device.exchange();
    let mut expected = pairs(&EXCHANGE);
    expected.push((new, ROOT_ID.to_owned()));
    assert_eq!(device.changes_in_order(), expected);
}

#[test]
fn an_exchange_goes_on_after_a_failure_of_its_own() {
    let mut device = Device::with_a_folder_in_each();
    device.exchange();
    assert_eq!(device.sync(), ["move"]);
    assert_eq!(device.changes_in_order(), pairs(&EXCHANGE));
}
