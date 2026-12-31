//! "Retry" at a folder or note: its change goes out before others that failed earlier.

use super::*;
use tearleads_client::repos::intents::LocalIntentLane::{
    ContainerCreate, ContainerMove, DocumentPlacement,
};

impl Device {
    /// Both changes have failed, the one of `first` before the one of `second`.
    fn assert_goes_first_if_asked_for(
        &mut self,
        lane: LocalIntentLane,
        [first, second]: [&str; 2],
        asked_for: &str,
    ) {
        for _ in 0..2 {
            assert_eq!(self.sync().len(), 1);
            self.host.advance_ms(UNTIL_NEXT_TRY_MS);
        }
        let next = self.next_change().unwrap();
        assert_eq!((next.0, next.1.as_str()), (lane, first));
        let sync = self.state.sync.as_mut().unwrap();
        sync.wake_item_for_manual_retry(&self.host, asked_for)
            .unwrap();
        let next = self.next_change().unwrap();
        assert_eq!((next.0, next.1.as_str()), (lane, second));
    }
}

#[test]
fn a_new_folder_that_the_user_asks_for_goes_first() {
    let mut device = Device::with_outer_and_inner();
    let first = device.create_folder_in(ROOT_ID);
    device.host.advance_ms(1);
    let second = device.create_folder_in(ROOT_ID);
    device.assert_goes_first_if_asked_for(ContainerCreate, [&first, &second], &second);
}

#[test]
fn so_does_a_moved_folder() {
    let mut device = Device::with_outer_and_inner();
    device.move_folder_to(OUTER, ARCHIVE);
    device.move_folder_to(INNER, ARCHIVE);
    device.assert_goes_first_if_asked_for(ContainerMove, [OUTER, INNER], INNER);
}

/// The write queue knows a note by its ID on this device, or else by that on the server.
#[test]
fn so_does_a_moved_note() {
    for asked_for in [NOTE, DOC_ID] {
        let mut device = Device::with_outer_and_inner();
        let other = "30000000-0000-4000-8000-000000000001";
        let note = json!({
            "localId": "other-note", "documentId": other, "containerId": INNER,
            "organizationId": ORG_ID, "documentKind": "note", "title": "note", "text": "note",
            "runtimePeerSeed": RUNTIME_SEED,
        });
        let _ = device.call("saveDocument", &note);
        let moved = crate::test_host::relink_document_proto(
            &device.host,
            &mut device.state,
            &crate::test_host::relink_replace_req("other-note", Some(INNER), ARCHIVE),
        )
        .unwrap();
        assert!(moved.changed);
        device.host.advance_ms(1);
        device.move_note(CTR_ID, ARCHIVE);
        device.assert_goes_first_if_asked_for(DocumentPlacement, [other, DOC_ID], asked_for);
    }
}
