//! A note that the user takes out of a folder has left it on the server before the folder
//! goes to where others can read it, although notes are moved after folders.

use super::*;
use tearleads_client::repos::move_leavers::{Leaver, folders_with_leavers};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, save_tombstone_hold,
};

#[path = "tests_names_of_leavers.rs"]
mod names;

const OTHER_NOTE: &str = "other-note";
const OTHER_DOC: &str = "30000000-0000-4000-8000-000000000001";

impl Device {
    /// The server has a second note, in `folder`.
    pub(super) fn put_note_into(&mut self, local_id: &str, document_id: &str, folder: &str) {
        let note = json!({
            "localId": local_id, "documentId": document_id, "containerId": folder,
            "organizationId": ORG_ID, "documentKind": "note", "title": "note", "text": "note",
            "runtimePeerSeed": RUNTIME_SEED,
        });
        let _ = self.call("saveDocument", &note);
    }

    pub(super) fn take_note(&mut self, local_id: &str, from: &str, to: &str) {
        let moved = crate::test_host::relink_document_proto(
            &self.host,
            &mut self.state,
            &crate::test_host::relink_replace_req(local_id, Some(from), to),
        )
        .unwrap();
        assert!(moved.changed);
        self.host.advance_ms(1);
    }

    /// The server has the note in `folder` as well.
    fn note_is_also_in(&mut self, folder: &str) {
        let req = crate::test_host::relink_links_req(NOTE, &[folder], &[]);
        let _ = crate::test_host::relink_document_proto(&self.host, &mut self.state, &req).unwrap();
        let mut storage = HostStoragePort::new(&self.host);
        let lane = LocalIntentLane::DocumentPlacement;
        assert!(delete_local_intent_by_lane_subject(&mut storage, lane, DOC_ID).unwrap());
    }

    /// The server has the note in `folder` as well, and the user takes it out of there.
    fn take_note_out_of_second(&mut self, folder: &str) {
        self.note_is_also_in(folder);
        let req = crate::test_host::relink_links_req(NOTE, &[], &[folder]);
        let _ = crate::test_host::relink_document_proto(&self.host, &mut self.state, &req).unwrap();
    }
}

#[test]
fn a_note_leaves_a_folder_before_the_folder_is_moved() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    // It has nothing to do with the note.
    device.move_folder_to(OUTER, ARCHIVE);
    let expected = [(OUTER, ARCHIVE), (DOC_ID, INNER), (CTR_ID, ARCHIVE)];
    assert_eq!(device.changes_in_order(), pairs(&expected));
}

#[test]
fn it_leaves_the_folders_further_up_as_well() {
    let mut device = Device::with_outer_and_inner();
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, CTR_ID, Some(OUTER), "Shared", None);
    device.take_note(NOTE, CTR_ID, INNER);
    device.move_folder_to(OUTER, ARCHIVE);
    let expected = [(DOC_ID, INNER), (OUTER, ARCHIVE)];
    assert_eq!(device.changes_in_order(), pairs(&expected));
}

#[test]
fn it_does_so_as_well_if_it_only_leaves_one_of_two_folders() {
    let mut device = Device::with_outer_and_inner();
    device.take_note_out_of_second(INNER);
    device.move_folder_to(INNER, ARCHIVE);
    let order = device.changes_in_order();
    let subjects: Vec<_> = order.iter().map(|(what, _)| what.as_str()).collect();
    assert_eq!(subjects, [DOC_ID, INNER]);
}

#[test]
fn a_note_that_stays_in_the_folder_keeps_nothing_back() {
    let mut device = Device::with_outer_and_inner();
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, IN_OUTER, Some(CTR_ID), "Below", None);
    // Into a folder below, and into a second one beside it.
    device.take_note(NOTE, CTR_ID, IN_OUTER);
    device.put_note_into(OTHER_NOTE, OTHER_DOC, CTR_ID);
    let req = crate::test_host::relink_links_req(OTHER_NOTE, &[INNER], &[]);
    let _ = crate::test_host::relink_document_proto(&device.host, &mut device.state, &req).unwrap();
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.next_change().unwrap().1, CTR_ID);
}

/// A listing says that the note is gone from the folder below, so that the user does not
/// see it there any more. No signed head has confirmed that.
#[test]
fn a_note_that_is_hidden_in_a_folder_below_does_not_stay_in_the_folder() {
    for hidden in [false, true] {
        let mut device = Device::with_outer_and_inner();
        let (host, state) = (&device.host, &mut device.state);
        upsert_synced_ctr(host, state, IN_OUTER, Some(CTR_ID), "Below", None);
        device.note_is_also_in(IN_OUTER);
        let hold = ContainerDocumentTombstoneHold {
            document_id: DOC_ID.to_owned(),
            container_id: IN_OUTER.to_owned(),
            tombstoned_at: "2026-04-08T00:00:00.000Z".to_owned(),
            attempts: 1,
            hidden,
            updated_at: "2026-04-08T00:00:00.000Z".to_owned(),
        };
        save_tombstone_hold(&mut HostStoragePort::new(&device.host), &hold).unwrap();
        let req = crate::test_host::relink_links_req(NOTE, &[INNER], &[CTR_ID]);
        assert!(
            crate::test_host::relink_document_proto(&device.host, &mut device.state, &req)
                .unwrap()
                .changed
        );
        device.move_folder_to(CTR_ID, ARCHIVE);
        let expected = if hidden { DOC_ID } else { CTR_ID };
        assert_eq!(
            device.next_change().unwrap().1,
            expected,
            "hidden: {hidden}"
        );
    }
}

/// Shared takes the note out of Outer, whichever folder in Shared the note is in.
#[test]
fn nor_does_one_that_only_leaves_a_folder_inside_another_one() {
    let mut device = Device::with_folder_in_outer(&[(INNER, ROOT_ID), (IN_OUTER, CTR_ID)]);
    device.refusal = 403;
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);

    device.take_note_out_of_second(IN_OUTER);
    device.move_folder_to(OUTER, INNER);
    assert_eq!(device.next_change().unwrap().1, OUTER);
}

#[test]
fn the_new_folder_of_the_note_goes_first() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    device.move_folder_to(INNER, ARCHIVE);
    let expected = [(INNER, ARCHIVE), (DOC_ID, INNER), (CTR_ID, ARCHIVE)];
    assert_eq!(device.changes_in_order(), pairs(&expected));
}

#[test]
fn a_folder_waits_while_the_move_of_its_note_fails_or_pauses() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, ARCHIVE);
    device.move_folder_to(CTR_ID, INNER);
    assert_eq!(device.sync(), ["move"]);
    assert_eq!(device.next_change().unwrap().1, DOC_ID);
    // As after a restart.
    device.state.sync.as_mut().unwrap().failed_tries = FailedTries::default();
    assert_eq!(device.next_change().unwrap().1, DOC_ID);
    device.pause_next();
    assert!(device.only_waits());
}

#[test]
fn a_folder_does_not_wait_for_a_note_that_only_the_user_can_move_on() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.next_change().unwrap().1, DOC_ID);
    device.set_intent_of(
        DOC_ID,
        "sync_status = 'denied', failure_code = 'move_access_denied'",
    );
    assert_eq!(device.next_change().unwrap().1, CTR_ID);

    device.set_intent_of(DOC_ID, "sync_status = 'pending', failure_code = NULL");
    assert_eq!(device.next_change().unwrap().1, DOC_ID);
    let held = r#"UPDATE "document_typed_places" SET held_path = 'elsewhere' WHERE local_id = ?1"#;
    exec_sql(&device.host, held, vec![SqlValue::Text(NOTE.to_owned())]);
    assert_eq!(device.next_change().unwrap().1, CTR_ID);
}

#[test]
fn nor_for_one_whose_new_folder_waits_for_the_user() {
    let mut device = Device::with_outer_and_inner();
    device.refusal = 403;
    device.move_folder_to(INNER, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);
    let new = device.create_folder_in(INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    for (from, to) in [(CTR_ID, INNER), (INNER, &new)] {
        device.take_note(NOTE, from, to);
        assert_eq!(device.next_change().unwrap().1, CTR_ID, "{to}");
    }
}

#[test]
fn nor_for_one_whose_new_folder_waits_for_a_payment() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.next_change().unwrap().1, DOC_ID);
    device.leave_bill_unpaid_for(INNER);
    assert_eq!(device.next_change().unwrap().1, CTR_ID);
}

/// The new folder can only be deleted after the note was taken out of it.
#[test]
fn a_note_does_not_wait_for_a_new_folder_that_is_deleted_again() {
    let mut device = Device::with_outer_and_inner();
    let new = device.create_folder_in(OUTER);
    let both = crate::test_host::relink_links_req(NOTE, &[INNER, &new], &[CTR_ID]);
    let _ =
        crate::test_host::relink_document_proto(&device.host, &mut device.state, &both).unwrap();
    device.move_folder_to(CTR_ID, ARCHIVE);
    let refused =
        crate::test_host::delete_container_proto(&device.host, &mut device.state, &new, None)
            .unwrap_err();
    assert!(refused.message.contains("is not empty"), "{refused:?}");
    let remove = crate::test_host::relink_links_req(NOTE, &[], &[&new]);
    let _ =
        crate::test_host::relink_document_proto(&device.host, &mut device.state, &remove).unwrap();
    let _ = crate::test_host::delete_container_proto(&device.host, &mut device.state, &new, None)
        .unwrap();
    let order = device.changes_in_order();
    let subjects: Vec<_> = order.iter().map(|(what, _)| what.as_str()).collect();
    assert_eq!(subjects, [DOC_ID, CTR_ID]);
}

/// The server may have the note in the folder that it was meant for at first.
#[test]
fn a_note_that_is_taken_back_leaves_the_folder_that_it_was_meant_for() {
    for is_moved_on in [false, true] {
        let mut device = Device::with_outer_and_inner();
        device.take_note(NOTE, CTR_ID, INNER);
        let next = if is_moved_on {
            device.take_note(NOTE, INNER, OUTER);
            OUTER
        } else {
            let cancelled = crate::test_host::relink_document_proto(
                &device.host,
                &mut device.state,
                &crate::test_host::relink_req(NOTE),
            )
            .unwrap();
            assert!(cancelled.changed);
            ""
        };
        device.move_folder_to(INNER, ARCHIVE);
        let order = device.changes_in_order();
        let subjects: Vec<_> = order.iter().map(|(what, _)| what.as_str()).collect();
        assert_eq!(subjects, [DOC_ID, INNER], "{next}");
    }
}

/// It is only taken back, so that it does not wait for the folder that it goes back to.
#[test]
fn it_does_so_even_if_its_old_folder_waits_for_the_user() {
    let mut device = Device::with_outer_and_inner();
    device.refusal = 403;
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);
    device.take_note(NOTE, CTR_ID, INNER);
    let _ = crate::test_host::relink_document_proto(
        &device.host,
        &mut device.state,
        &crate::test_host::relink_req(NOTE),
    )
    .unwrap();
    device.move_folder_to(INNER, ARCHIVE);
    assert_eq!(device.next_change().unwrap().1, DOC_ID);
}

#[test]
fn a_move_out_of_an_old_backup_has_no_list_of_folders() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    let sql = r#"DELETE FROM "document_intent_link_targets""#;
    exec_sql(&device.host, sql, Vec::new());
    let expected = [(DOC_ID, INNER), (CTR_ID, ARCHIVE)];
    assert_eq!(device.changes_in_order(), pairs(&expected));
}

/// Two folders exchange a note each and are then moved. One of them has to go first.
#[test]
fn an_exchange_of_notes_does_not_get_stuck() {
    let mut device = Device::with_outer_and_inner();
    device.put_note_into(OTHER_NOTE, OTHER_DOC, INNER);
    device.take_note(NOTE, CTR_ID, INNER);
    device.take_note(OTHER_NOTE, INNER, CTR_ID);
    device.move_folder_to(CTR_ID, ARCHIVE);
    device.move_folder_to(INNER, ARCHIVE);
    let expected = [
        (CTR_ID, ARCHIVE),
        (OTHER_DOC, CTR_ID),
        (INNER, ARCHIVE),
        (DOC_ID, INNER),
    ];
    assert_eq!(device.changes_in_order(), pairs(&expected));
}

/// Each step reads the whole order again, so it must not grow with every note.
#[test]
fn many_notes_that_go_to_one_folder_are_read_as_one() {
    let mut device = Device::with_outer_and_inner();
    for number in 0..40 {
        let (local_id, id) = (format!("n{number}"), format!("{number:08}{}", &DOC_ID[8..]));
        device.put_note_into(&local_id, &id, CTR_ID);
        device.take_note(&local_id, CTR_ID, INNER);
    }
    device.move_folder_to(CTR_ID, ARCHIVE);
    let mut storage = HostStoragePort::new(&device.host);
    let leavers = folders_with_leavers(&mut storage, "documents").unwrap();
    let [leaving] = &leavers[..] else {
        panic!("{leavers:?}");
    };
    assert_eq!(leaving.folder, CTR_ID);
    assert_eq!(leaving.leaver, Leaver::Notes(vec![INNER.to_owned()]));
}
