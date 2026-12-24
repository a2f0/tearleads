//! The write queue names what a folder waits for that is kept back.

use super::*;
use crate::commands_pending_writes::list_pending_writes_core;
use crate::sync_intent_eligible::name_leavers;

impl Device {
    /// What the queue says that `folder` waits for: a name, whether it is a folder, and how
    /// many more there are.
    fn waited_for_by(&self, folder: &str) -> Option<(Option<String>, bool, u64)> {
        let mut writes = list_pending_writes_core(&self.host, 500).unwrap();
        let engine = &self.state.sync.as_ref().unwrap().engine;
        let mut storage = HostStoragePort::new(&self.host);
        name_leavers(engine, &mut storage, &mut writes).unwrap();
        let mut intents = writes.local_intents.iter();
        let moved = intents.find(|i| i.subject_id == folder).unwrap();
        let leaver = writes.intent_leavers.get(&moved.id)?;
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

/// Neither goes out before the user has done something, and the folder does not wait for them.
#[test]
fn it_does_not_count_what_only_the_user_can_move_on() {
    let mut device = Device::with_outer_and_inner();
    device.put_note_into(OTHER_NOTE, OTHER_DOC, CTR_ID);
    device.take_note(NOTE, CTR_ID, INNER);
    device.take_note(OTHER_NOTE, CTR_ID, INNER);
    device.move_folder_to(CTR_ID, ARCHIVE);
    assert_eq!(device.waited_for_by(CTR_ID).unwrap().2, 1);
    device.set_note_intent("sync_status = 'denied', failure_code = 'move_access_denied'");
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
