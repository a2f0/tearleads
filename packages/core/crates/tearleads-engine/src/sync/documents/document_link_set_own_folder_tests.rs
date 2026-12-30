//! Waiting moves that only take a document out of a folder. Earlier versions could
//! store one for the folder that the document is to be in.

use tearleads_client::repos::document_runtime::{IntentLinkOperation, replace_intent_link_targets};

use super::*;

/// Replays a move that takes the document out of `folder`, to be in `wanted_in`.
fn leave(case: &mut Link, folder: &str, wanted_in: &str) -> Result<bool, SyncError> {
    let mut intent = placement();
    wanted_in.clone_into(&mut intent.target_container_id);
    let db = &mut case.world.db;
    upsert_local_intent(db, &intent).unwrap();
    let unlink = [(IntentLinkOperation::Unlink, folder.to_owned())];
    replace_intent_link_targets(db, &intent.id, &intent.id, &unlink).unwrap();
    case.run(Some(&intent))
}

fn is_waiting(case: &mut Link) -> bool {
    let lane = LocalIntentLane::DocumentPlacement;
    let intent = get_local_intent(&mut case.world.db, lane, DOCUMENT).unwrap();
    intent.is_some()
}

/// The document is in `FOLDER` only.
fn in_one_folder() -> Link {
    let alice = World::new().alice;
    Link::new(make_root_plan(&mut TestRng(56), HOME, TARGET, &alice).writer_projection)
}

#[test]
fn a_document_is_not_taken_out_of_the_folder_that_it_is_to_be_in() {
    let mut case = in_one_folder();
    assert!(leave(&mut case, FOLDER, FOLDER).unwrap());
    assert_eq!((case.sent.len(), case.unlinks, case.reads), (0, 0, 0));
    assert!(!is_waiting(&mut case));
}

#[test]
fn a_document_leaves_one_of_its_two_folders() {
    let mut case = in_one_folder();
    assert!(case.link().unwrap());
    let alice = &case.world.alice;
    case.served = make_root_plan(&mut TestRng(51), HOME, FOLDER, alice).writer_projection;
    assert!(leave(&mut case, FOLDER, TARGET).unwrap());
    assert_eq!((case.sent.len(), case.unlinks), (0, 1));
    assert!(!is_waiting(&mut case));
}

#[test]
fn a_document_does_not_leave_its_last_folder_for_one_that_it_is_not_in() {
    let mut case = in_one_folder();
    let refused = leave(&mut case, FOLDER, TARGET).unwrap_err().to_string();
    assert!(refused.contains("cannot unlink last"), "{refused}");
    assert_eq!((case.sent.len(), case.unlinks), (0, 0));
    assert!(is_waiting(&mut case));
}
