//! What the user takes out of a folder leaves it on the server before the folder goes to
//! where others can read it. That must hold as well when the first of the two moves fails.

use super::*;
use crate::host_bridge::EngineHostCallbacks as _;
use crate::sync_failed_tries::FailedTries;
use tearleads_client::repos::intents::LocalIntentRecord;

#[path = "tests_any_moves.rs"]
mod any_moves;
#[path = "tests_notes_out_of_moved_folders.rs"]
mod notes;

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
    for is_forgotten in [false, true] {
        an_older_move_waits_for_what_failed(is_forgotten);
    }
}

fn an_older_move_waits_for_what_failed(is_forgotten: bool) {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, INNER, Some(ROOT_ID), "Inner", None);
    let _ = device.sync();
    device.move_folder_to(OUTER, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    device.move_folder_to(INNER, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);
    let mut storage = HostStoragePort::new(&device.host);
    let next = device.next_change().unwrap();
    assert_eq!((next.1.as_str(), next.2.as_str()), (INNER, ARCHIVE));
    assert!(delete_local_intent_by_lane_subject(&mut storage, next.0, INNER).unwrap());
    if is_forgotten {
        // As after a restart.
        device.state.sync.as_mut().unwrap().failed_tries = FailedTries::default();
    }
    let order = device.changes_in_order();
    assert_eq!(order, pairs(&[(CTR_ID, ARCHIVE), (OUTER, INNER)]));
}

/// It ends only when the user takes it back, which may never happen.
#[test]
fn a_move_refused_for_good_keeps_no_folder_back() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let _ = device.sync();
    device.refusal = 403;
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);
    device.move_folder_to(OUTER, ARCHIVE);
    assert_eq!(device.next_change().unwrap().1, OUTER);
}

#[test]
fn nor_does_a_move_that_waits_for_one_among_others() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, INNER, Some(ROOT_ID), "Inner", None);
    upsert_synced_ctr(host, state, IN_INNER, Some(ROOT_ID), "Beside", None);
    let _ = device.sync();
    device.refusal = 403;
    device.move_folder_to(INNER, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);

    device.move_folder_to(OUTER, ARCHIVE);
    device.move_folder_to(IN_INNER, INNER);
    let new = device.create_folder_in(INNER);
    for target in [INNER, IN_INNER, &new] {
        device.move_folder_to(CTR_ID, target);
        assert_eq!(device.next_change().unwrap().1, OUTER, "{target}");
    }
}

/// A folder that only the user can move on has the same effect if it is the new place itself,
/// or if it lies above it, and whatever else is waited for.
#[test]
fn nor_does_one_whose_new_place_the_user_has_to_confirm() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, INNER, Some(ROOT_ID), "Inner", None);
    let _ = device.sync();
    let new = device.create_folder_in(ROOT_ID);
    assert_eq!(device.sync(), ["create folder"]);
    device.move_folder_to(CTR_ID, &new);
    device.move_folder_to(OUTER, ARCHIVE);
    assert_eq!(device.next_change().unwrap().1, new);
    device.hold_place_of(CTR_ID);
    assert_eq!(device.next_change().unwrap().1, OUTER);

    device.move_folder_to(INNER, &new);
    device.hold_place_of(INNER);
    device.move_folder_to(CTR_ID, INNER);
    assert_eq!(device.next_change().unwrap().1, OUTER);
}

#[test]
fn nor_does_one_into_a_new_folder_that_was_refused() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, INNER, Some(ROOT_ID), "Inner", None);
    let _ = device.sync();
    device.move_folder_to(INNER, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);
    let new = device.create_folder_in(INNER);
    let refuse = r#"UPDATE "local_intents" SET sync_status = 'denied' WHERE subject_id = ?1"#;
    exec_sql(&device.host, refuse, vec![SqlValue::Text(new.clone())]);
    device.move_folder_to(CTR_ID, &new);
    device.move_folder_to(OUTER, ARCHIVE);
    assert_eq!(device.next_change().unwrap().1, OUTER);
}

#[test]
fn a_move_that_is_tried_again_after_a_pause_keeps_its_old_folder_back() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let _ = device.sync();
    device.move_folder_to(CTR_ID, ARCHIVE);
    device.pause_next();
    device.move_folder_to(OUTER, ARCHIVE);
    assert!(device.only_waits());
    device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    assert_eq!(device.next_change().unwrap().1, CTR_ID);
}

#[test]
fn so_does_a_move_into_a_new_folder_whose_creation_waits() {
    for waits_for_listing in [true, false] {
        let mut device = Device::new();
        device.put_folder_into_outer();
        let _ = device.sync();
        let folder = json!({
            "parentId": ROOT_ID, "organizationId": ORG_ID, "name": "New",
            "awaitParentListing": waits_for_listing, "runtimePeerSeed": RUNTIME_SEED,
        });
        let created = device.call("createChildContainer", &folder);
        if !waits_for_listing {
            device.pause_next();
        }
        let new = created["container"]["id"].as_str().unwrap();
        device.move_folder_to(CTR_ID, new);
        device.move_folder_to(OUTER, ARCHIVE);
        assert!(device.only_waits(), "{waits_for_listing}");
    }
}

/// It may have gone through already, and then more people read the folder until it is back.
#[test]
fn a_move_that_the_user_takes_back_is_not_kept_back() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let _ = device.sync();
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);
    device.move_folder_to(OUTER, ARCHIVE);
    assert_eq!(device.next_change().unwrap().1, CTR_ID);
    device.cancel_move_of(OUTER);
    assert_eq!(device.next_change().unwrap().1, OUTER);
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
    /// Whether nothing goes out before time has passed or a listing has come.
    fn only_waits(&self) -> bool {
        let sync = self.state.sync.as_ref().unwrap();
        let next = select_next_eligible_intent(sync, &self.host).unwrap();
        matches!(
            next,
            SelectedIntent::RetryCooldown { .. } | SelectedIntent::WaitParentListing { .. }
        )
    }

    /// The user has to confirm the new place of the folder.
    fn hold_place_of(&self, folder: &str) {
        let sql = r#"INSERT OR REPLACE INTO "document_typed_places"
                       (app_kind, local_id, container_id, path, held_path)
                     VALUES ('container-metadata', ?1, ?1, 'here', 'elsewhere')"#;
        exec_sql(&self.host, sql, vec![SqlValue::Text(folder.to_owned())]);
    }

    /// The server refuses the change for now, so that it is tried again after a while.
    fn pause(&mut self, intent: &LocalIntentRecord) {
        let now_ms = self.host.now_ms();
        let sync = self.state.sync.as_mut().unwrap();
        let _ = if intent.lane == LocalIntentLane::ContainerCreate {
            sync.record_adoption_retry_backoff(&intent.subject_id, now_ms)
        } else {
            sync.record_refused_move_retry(intent, now_ms)
        };
    }

    fn pause_next(&mut self) {
        let sync = self.state.sync.as_ref().unwrap();
        let next = select_next_eligible_intent(sync, &self.host).unwrap();
        let SelectedIntent::Run(work) = next else {
            panic!("nothing is sent");
        };
        let ReplayWorkItem::Intent(intent) = *work else {
            panic!("{work:?}");
        };
        self.pause(&intent);
    }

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

/// Shared is no part of the circle. It only waits until its folder has gone into Outer.
#[test]
fn a_folder_that_waits_for_an_exchange_does_not_go_before_it() {
    let mut device = Device::with_a_folder_in_each();
    let leaf = "20000000-0000-4000-8000-00000000007c";
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, leaf, Some(CTR_ID), "Leaf", None);
    device.move_folder_to(leaf, OUTER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    device.exchange();
    let expected = [
        (OUTER, ARCHIVE),
        (leaf, OUTER),
        (CTR_ID, ARCHIVE),
        (IN_INNER, OUTER),
        (INNER, ARCHIVE),
        (IN_OUTER, INNER),
    ];
    assert_eq!(device.changes_in_order(), pairs(&expected));
}
