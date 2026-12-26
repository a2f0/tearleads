//! The write queue names what a folder waits for that is kept back.

use tearleads_proto::engine::v1::{
    ListPendingWritesRequest, ListPendingWritesResponse, PendingWriteObjectKind,
    PendingWriteOperationKind,
};

use super::*;
use crate::tests_proto_dispatch::call_proto;

const LIST: &str = "tearleads.engine.v1.EngineQueryService/ListPendingWrites";

impl Device {
    fn queue(&mut self, with_leavers: bool) -> ListPendingWritesResponse {
        let request = ListPendingWritesRequest {
            with_leavers,
            ..ListPendingWritesRequest::default()
        };
        call_proto(&self.host, &mut self.state, LIST, &request).unwrap()
    }

    /// What the queue says that `folder` waits for: a name, whether it is a folder, and how
    /// many more there are.
    fn waited_for_by(&mut self, folder: &str) -> Option<(Option<String>, bool, u64)> {
        let writes = self.queue(true);
        let item = writes
            .items
            .iter()
            .find(|i| i.object_kind() == PendingWriteObjectKind::Container && i.local_id == folder)
            .unwrap();
        let moved = item
            .operations
            .iter()
            .find(|op| op.kind() == PendingWriteOperationKind::Move)
            .unwrap();
        let leaver = moved.leaver.as_ref()?;
        Some((leaver.name.clone(), leaver.is_folder, leaver.others))
    }
}

#[test]
fn it_names_the_note_that_has_to_leave_until_it_has_left() {
    let mut device = Device::with_outer_and_inner();
    device.put_note_into(OTHER_NOTE, OTHER_DOC, CTR_ID);
    device.take_note(OTHER_NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    // It has nothing to do with the note.
    device.move_folder_to(OUTER, ARCHIVE);
    let note = (Some("note".to_owned()), false, 0);
    assert_eq!(device.waited_for_by(CTR_ID), Some(note));
    assert_eq!(device.waited_for_by(OUTER), None);

    let mut storage = HostStoragePort::new(&device.host);
    let lane = LocalIntentLane::DocumentPlacement;
    assert!(delete_local_intent_by_lane_subject(&mut storage, lane, OTHER_DOC).unwrap());
    assert_eq!(device.waited_for_by(CTR_ID), None);
}

fn count_leavers(writes: &ListPendingWritesResponse) -> usize {
    writes
        .items
        .iter()
        .flat_map(|item| &item.operations)
        .filter(|op| op.leaver.is_some())
        .count()
}

/// The reason takes a while to work out if many notes wait.
#[test]
fn it_does_so_only_if_it_is_asked_to() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(count_leavers(&device.queue(true)), 1);
    assert_eq!(count_leavers(&device.queue(false)), 0);
}

#[test]
fn it_is_shown_without_the_name_if_that_cannot_be_read() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    let sql = r#"DROP TABLE "document_intent_link_targets""#;
    exec_sql(&device.host, sql, Vec::new());
    let writes = device.queue(true);
    assert_eq!(writes.items.len(), 2);
    assert_eq!(count_leavers(&writes), 0);
    assert!(
        writes
            .leavers_error
            .as_deref()
            .is_some_and(|err| err.contains("document_intent_link_targets")),
        "expected leavers_error to name the failed table, got {:?}",
        writes.leavers_error
    );
    assert_eq!(device.queue(false).leavers_error, None);
    // The sync reports it.
    let sync = device.state.sync.as_ref().unwrap();
    assert!(select_next_eligible_intent(sync, &device.host).is_err());
}

#[test]
fn it_reports_leavers_error_when_all_folder_moves_wait_for_a_new_folder() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    let new = device.create_folder_in(ROOT_ID);
    device.move_folder_to(CTR_ID, &new);
    // All folder moves are blocked on `new`, so sync's move selector skips `find_kept_back`.
    let sql = r#"DROP TABLE "document_intent_link_targets""#;
    exec_sql(&device.host, sql, Vec::new());
    let writes = device.queue(true);
    assert_eq!(count_leavers(&writes), 0);
    assert!(
        writes
            .leavers_error
            .as_deref()
            .is_some_and(|err| err.contains("document_intent_link_targets")),
        "expected leavers_error when all folder moves wait on a new folder, got {:?}",
        writes.leavers_error
    );
}

#[test]
fn it_reports_leavers_error_when_reading_the_leaver_name_fails() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    // Sync never reads `document_projection.title`, so only `moved_item` sees this decode error.
    exec_sql(
        &device.host,
        r#"UPDATE "document_projection" SET title = X'deadbeef' WHERE local_id = ?1"#,
        vec![SqlValue::Text(NOTE.to_owned())],
    );
    let writes = device.queue(true);
    assert_eq!(writes.items.len(), 2);
    assert_eq!(count_leavers(&writes), 0);
    assert!(
        writes.leavers_error.is_some(),
        "expected leavers_error when moved_item fails"
    );
}

/// No folder move can go out here.
#[test]
fn it_names_the_note_as_well_if_the_new_folder_is_not_created_yet() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    let new = device.create_folder_in(ROOT_ID);
    device.move_folder_to(CTR_ID, &new);
    assert!(device.waited_for_by(CTR_ID).is_some());
}

#[test]
fn a_refusal_of_the_folder_itself_says_more() {
    let mut device = Device::with_outer_and_inner();
    device.take_note(NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert!(device.waited_for_by(CTR_ID).is_some());
    device.set_intent_of(CTR_ID, "failure_code = 'move_access_denied'");
    // It is tried again, and is still kept back.
    assert_eq!(device.next_change().unwrap().1, DOC_ID);
    assert_eq!(device.waited_for_by(CTR_ID), None);
}

#[test]
fn it_names_a_folder_and_counts_all_that_have_to_leave() {
    let mut device = Device::with_folder_in_outer(&[(INNER, ROOT_ID)]);
    device.move_folder_to(CTR_ID, INNER);
    device.move_folder_to(OUTER, ARCHIVE);
    let (name, is_folder, others) = device.waited_for_by(OUTER).unwrap();
    assert_eq!(
        (name.as_deref(), is_folder, others),
        (Some("Shared"), true, 0)
    );

    // Two go to the same folder, and one to another.
    for (number, target) in [INNER, INNER, ARCHIVE].into_iter().enumerate() {
        let (local_id, id) = (format!("n{number}"), format!("{number:08}{}", &DOC_ID[8..]));
        device.put_note_into(&local_id, &id, OUTER);
        device.take_note(&local_id, OUTER, target);
    }
    assert_eq!(device.waited_for_by(OUTER).unwrap().2, 3);
}

/// The user has to confirm the new place of Shared, so that Outer waits only for the note.
#[test]
fn it_does_not_count_a_folder_whose_new_place_the_user_has_to_confirm() {
    let mut device = Device::with_folder_in_outer(&[(INNER, ROOT_ID)]);
    device.put_note_into(OTHER_NOTE, OTHER_DOC, OUTER);
    device.take_note(OTHER_NOTE, OUTER, ARCHIVE);
    device.move_folder_to(CTR_ID, INNER);
    device.move_folder_to(OUTER, ARCHIVE);
    assert_eq!(device.waited_for_by(OUTER).unwrap().2, 1);
    device.hold_place_of(CTR_ID);
    let note = (Some("note".to_owned()), false, 0);
    assert_eq!(device.waited_for_by(OUTER), Some(note));
}

#[test]
fn nor_a_note_that_was_refused() {
    let mut device = Device::with_outer_and_inner();
    device.put_note_into(OTHER_NOTE, OTHER_DOC, CTR_ID);
    device.take_note(NOTE, CTR_ID, INNER);
    device.take_note(OTHER_NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.waited_for_by(CTR_ID).unwrap().2, 1);
    device.set_intent_of(
        DOC_ID,
        "sync_status = 'denied', failure_code = 'move_access_denied'",
    );
    assert_eq!(device.waited_for_by(CTR_ID).unwrap().2, 0);
}

/// One of them goes first, and only the other one waits.
#[test]
fn a_folder_that_opens_a_circle_waits_for_nothing() {
    let mut device = Device::with_outer_and_inner();
    device.put_note_into(OTHER_NOTE, OTHER_DOC, INNER);
    device.take_note(NOTE, CTR_ID, INNER);
    device.take_note(OTHER_NOTE, INNER, CTR_ID);
    device.move_folder_to(CTR_ID, ARCHIVE);
    device.move_folder_to(INNER, ARCHIVE);
    assert_eq!(device.waited_for_by(CTR_ID), None);
    assert!(device.waited_for_by(INNER).is_some());
}
