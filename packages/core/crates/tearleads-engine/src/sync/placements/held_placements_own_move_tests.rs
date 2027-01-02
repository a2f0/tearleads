//! A move of this device that the server refuses, or that the user takes back, and what
//! a listing has said about the note meanwhile.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::document_runtime::IntentLinkOperation as Op;
use tearleads_client::repos::document_runtime::list_intent_link_targets;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::intent_ops::{get_local_intent, wake_two_factor_denied_intents};
use tearleads_client::repos::intents::LocalIntentLane;

use super::evidence::PlacementEvidence::{Disputed, Hidden};
use super::fixtures::{Device, HOME, NONE, Note, OTHER, after, answers, heads_of, refuses, shown};
use crate::blobs::PureRustBulkCrypto;
use crate::editing::{EditingError, RelinkDocumentInput, RelinkDocumentResult, relink_document};
use crate::sync::document_link_set::DocumentLinkSetOp::{Link, Unlink};
use crate::sync::documents::document_link_set_helpers::replay_document_placement_intent;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor_doc_adopt_tests::park_move_as_denied;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, status_resp,
};
use crate::test_support::{FixedClock, seed_container};

/// A folder that the server has not said anything about.
const THIRD: &str = "ctr-third";

/// What the Explorer asks for: a move from `source`, if a folder shows the note, to
/// `target`, or `added` folders, or with none of them to take a move back.
fn relink(
    device: &mut Device,
    note: &Note,
    [source, target]: [Option<&str>; 2],
    added: &[&str],
) -> RelinkDocumentResult {
    try_relink(device, note, [source, target], added).unwrap()
}

fn try_relink(
    device: &mut Device,
    note: &Note,
    [source, target]: [Option<&str>; 2],
    added: &[&str],
) -> Result<RelinkDocumentResult, EditingError> {
    let added = Vec::from_iter(added.iter().map(|&id| id.to_owned()));
    let input = RelinkDocumentInput {
        local_id: Some(&note.local_id),
        document_id: Some(&note.id),
        target_container_id: target,
        source_container_id: source,
        add_container_ids: &added,
        remove_container_ids: &[],
        replace_linked_containers: false,
        now_iso: &after(0),
    };
    let mut rng = SplitMixRng(0x11 + u64::from(target.is_some()) + added.len() as u64);
    relink_document(&mut device.world.db, &mut rng, &input)
}

/// What the waiting move is to do with each folder.
fn targets(device: &mut Device, note: &Note) -> Vec<(Op, String)> {
    let (db, lane) = (&mut device.world.db, LocalIntentLane::DocumentPlacement);
    let waiting = get_local_intent(db, lane, &note.id).unwrap().unwrap();
    let of_move = list_intent_link_targets(db, std::slice::from_ref(&waiting.id)).unwrap();
    let mut targets = of_move.into_sorted_vec().into_iter();
    let targets = targets.next().map(|(_, targets)| targets);
    let of = targets.unwrap_or_default().into_iter();
    of.map(|one| (one.operation, one.container_id)).collect()
}

/// How many folders the user has agreed with the readers of, for what they type.
fn agreed(device: &mut Device, note: &Note) -> usize {
    let rows = device.world.db.exec(&SqlQuery {
        sql: "SELECT 1 FROM document_typed_places WHERE local_id = ?1 AND container_id <> '' AND path <> '' AND path <> '/'".to_owned(),
        bindings: vec![SqlValue::Text(note.local_id.clone())],
    });
    rows.unwrap().rows.len()
}

/// The server takes the move, whose folders this device has read. Returns the head.
fn is_accepted(device: &mut Device, note: &Note) -> Value {
    let head = note.head().clone();
    device
        .lane
        .prime_verified_doc_projection(note.id.clone(), head);
    for plan in [&device.world.root, &device.world.other] {
        let folder = plan.writer_projection.clone();
        let id = folder["containerId"].as_str().unwrap().to_owned();
        device.lane.prime_verified_container_projection(id, folder);
    }
    let takes = |_: &HttpRequest| status_resp(200, &json!({ "attachments": [] }));
    assert!(send_move(device, note, takes));
    let own = device.lane.cached_verified_doc_projection(&note.id);
    own.unwrap().clone()
}

/// The user saw the note in no folder, or on a page that still shows the one it has left,
/// and expects it in the target alone. Its head still names the folder that hides it.
#[test]
fn a_move_out_of_recovery_takes_the_note_out_of_the_folder_that_hides_it() {
    for source in [None, Some(HOME)] {
        let mut device = Device::new();
        let note = device.note("doc-1");
        let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
        let moved = relink(&mut device, &note, [source, Some(OTHER)], &[]);
        assert_eq!(moved.linked_container_ids, [OTHER]);
        let expected = [(Op::Link, OTHER), (Op::Unlink, HOME)];
        let expected = expected.map(|(op, id)| (op, id.to_owned()));
        assert_eq!(targets(&mut device, &note), expected);
        assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
        let own = is_accepted(&mut device, &note);
        let linked = &own["documentManifest"]["state"]["linkedContainerIds"];
        assert_eq!(*linked, json!([OTHER]));
        assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    }
}

/// The note is then where it was, in Recovery, until a head that is read for this decides.
/// The user has not agreed with the readers of the folder that hides it.
#[test]
fn a_move_out_of_recovery_that_is_taken_back_leads_back_there() {
    for source in [None, Some(HOME)] {
        let mut device = Device::new();
        let note = device.note("doc-1");
        let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
        let _ = relink(&mut device, &note, [source, Some(OTHER)], &[]);
        let run = device.run(1, refuses(403));
        assert_eq!(run.asked(), [] as [Vec<String>; 0]);
        let back = relink(&mut device, &note, [None, None], &[]);
        assert!(back.changed && back.intent_enqueued);
        assert_eq!(
            (
                back.primary_container_id.as_str(),
                back.linked_container_ids
            ),
            ("", vec![])
        );
        assert_eq!(device.shown(&note), shown(&[], None));
        assert_eq!(device.links(&note), [HOME]);
        let waits = Hidden { attempts: 0 };
        assert_eq!(device.evidence(&note), [(HOME.to_owned(), waits)]);
        assert_eq!(agreed(&mut device, &note), 0);
        assert!(send_move(&mut device, &note, heads_of(&[&note])));
        assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    }
}

/// A note that `HOME` shows and `OTHER` hides, on a device that knows `THIRD`.
fn hidden_in_other() -> (Device, Note) {
    let mut device = Device::new();
    device.set_level(HOME, "read");
    let organization_id = device.world.alice.author.organization_id.clone();
    seed_container(&mut device.world.db, THIRD, &organization_id, None, true);
    let note = device.note_in_both("doc-1");
    let _ = device.list(OTHER, &[], &[note.tombstone(OTHER, 0)]);
    assert_eq!(device.record(&note).effective_access_level, "admin");
    (device, note)
}

/// A note in `HOME` and `OTHER`, on a device that knows `HOME` and `THIRD`.
fn in_unseen_other() -> (Device, Note) {
    let mut device = Device::new();
    let organization_id = device.world.alice.author.organization_id.clone();
    seed_container(&mut device.world.db, THIRD, &organization_id, None, true);
    let note = device.note_in_both("doc-1");
    forget_folder(&mut device, OTHER);
    (device, note)
}

fn forget_folder(device: &mut Device, folder: &str) {
    let forget = SqlQuery {
        sql: "DELETE FROM containers WHERE id = ?1".to_owned(),
        bindings: vec![SqlValue::Text(folder.to_owned())],
    };
    device.world.db.exec(&forget).unwrap();
}

/// The page still shows the folder that hides the note, and the user moves it from there.
#[test]
fn a_move_from_the_folder_that_hides_the_note_takes_it_out_of_that_one() {
    let (mut device, note) = hidden_in_other();
    let moved = relink(&mut device, &note, [Some(OTHER), Some(THIRD)], &[]);
    assert_eq!(moved.linked_container_ids, [HOME, THIRD]);
    let expected = [(Op::Unlink, OTHER), (Op::Link, THIRD)];
    let expected = expected.map(|(op, id)| (op, id.to_owned()));
    assert_eq!(targets(&mut device, &note), expected);
    assert_eq!(device.links(&note), [HOME, THIRD]);
    assert_eq!(device.shown(&note), shown(&[HOME, THIRD], Some(THIRD)));
}

/// The user does not see the hidden folder, but may write in the note because of it.
#[test]
fn a_folder_that_is_added_changes_nothing_about_the_one_that_hides_the_note() {
    let (mut device, note) = hidden_in_other();
    let hidden = [(OTHER.to_owned(), Hidden { attempts: 0 })];
    let added = relink(&mut device, &note, [None, None], &[THIRD]);
    assert_eq!(added.linked_container_ids, [HOME, THIRD]);
    let expected = [(Op::Link, THIRD.to_owned())];
    assert_eq!(targets(&mut device, &note), expected);
    assert_eq!(device.links(&note), [OTHER, HOME, THIRD]);
    assert_eq!(device.shown(&note), shown(&[HOME, THIRD], Some(HOME)));
    // The lane leaves it alone while the change waits.
    let run = device.run(1, refuses(403));
    assert_eq!(run.asked(), [] as [Vec<String>; 0]);
    assert_eq!(device.evidence(&note), hidden);
    assert_eq!(device.record(&note).effective_access_level, "admin");
    let back = relink(&mut device, &note, [None, None], &[]);
    assert!(back.changed);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    assert_eq!(device.evidence(&note), hidden);
}

/// Somebody else has put the note into a folder that this user cannot see. It stays there, and
/// the user can still put it into other folders and take it out of them.
#[test]
fn a_note_moves_between_folders_while_it_is_in_one_that_the_user_cannot_see() {
    let (mut device, note) = in_unseen_other();
    let added = relink(&mut device, &note, [None, None], &[THIRD]);
    assert_eq!(added.linked_container_ids, [OTHER, HOME, THIRD]);
    assert_eq!(added.primary_container_id, HOME);
    assert_eq!(targets(&mut device, &note), [(Op::Link, THIRD.to_owned())]);
    // That adds the readers of one folder to those whom the user would write to anyway. The
    // device knows the readers of the unseen one from its signed head.
    assert_eq!(agreed(&mut device, &note), 3);

    let removed = relink(&mut device, &note, [Some(HOME), None], &[]);
    assert_eq!(removed.linked_container_ids, [OTHER, THIRD]);
    assert_eq!(removed.primary_container_id, THIRD);
    let expected = [(Op::Unlink, HOME), (Op::Link, THIRD)];
    let expected = expected.map(|(op, id)| (op, id.to_owned()));
    assert_eq!(targets(&mut device, &note), expected);
    assert_eq!(device.links(&note), [OTHER, THIRD]);
}

/// Then it is back in the folders it had, and the one that the user can see shows it first.
#[test]
fn a_move_that_is_taken_back_does_not_lead_to_a_folder_that_the_user_cannot_see() {
    let (mut device, note) = in_unseen_other();
    for source in [Some(HOME), None, Some(OTHER)] {
        let folders = [source, Some(THIRD)];
        let moved = relink(&mut device, &note, folders, &[]);
        assert_eq!(moved.primary_container_id, THIRD);
        let back = relink(&mut device, &note, [None, None], &[]);
        assert_eq!(back.primary_container_id, HOME);
        assert_eq!(device.shown(&note), shown(&[OTHER, HOME], Some(HOME)));
    }
}

/// Here only the new folder is one that they can see, so the note stays there.
#[test]
fn a_move_is_not_taken_back_to_folders_that_the_user_cannot_see() {
    let (mut device, note) = in_unseen_other();
    let _ = relink(&mut device, &note, [None, Some(THIRD)], &[]);
    forget_folder(&mut device, HOME);
    let refused = try_relink(&mut device, &note, [None, None], &[]);
    let is_refused = matches!(refused, Err(EditingError::ContainerNotFound(_)));
    assert!(is_refused, "{refused:?}");
    assert_eq!(device.shown(&note).main.as_deref(), Some(THIRD));
}

#[test]
fn a_note_that_a_folder_hides_is_shown_first_in_another_that_the_user_can_see() {
    let (mut device, note) = in_unseen_other();
    let links = [HOME, OTHER, THIRD];
    replace_document_container_links(&mut device.world.db, &note.id, &links, &after(0)).unwrap();
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    assert_eq!(device.shown(&note), shown(&[OTHER, THIRD], Some(THIRD)));
}

/// A refusal puts the note back where its head has it, and there the user sees it first in a
/// folder that they can see.
#[test]
fn a_refused_move_does_not_lead_to_a_folder_that_the_user_cannot_see() {
    let (mut device, note) = in_unseen_other();
    let _ = relink(&mut device, &note, [None, Some(THIRD)], &[]);
    assert_eq!(device.shown(&note).main.as_deref(), Some(THIRD));
    let head = note.head().clone();
    device
        .lane
        .insert_verified_doc_projection(note.id.clone(), head);
    assert!(!send_move(&mut device, &note, refuses(403)));
    assert_eq!(device.shown(&note), shown(&[OTHER, HOME], Some(HOME)));
}

/// Otherwise the user would lose sight of it, or put it where nobody here knows who reads it.
#[test]
fn a_note_stays_in_a_folder_that_the_user_can_see_and_goes_to_no_unknown_one() {
    let (mut device, note) = in_unseen_other();
    for (folders, added, unseen) in [
        ([Some(HOME), None], &[][..], OTHER),
        ([None, None], &["ctr-unknown"], "ctr-unknown"),
        ([Some(HOME), Some("ctr-unknown")], &[], "ctr-unknown"),
        ([None, Some(OTHER)], &[], OTHER),
    ] {
        let refused = try_relink(&mut device, &note, folders, added);
        let Err(EditingError::ContainerNotFound(folder)) = refused else {
            panic!("{refused:?}");
        };
        assert_eq!(folder, unseen);
        assert_eq!(device.links(&note), [OTHER, HOME]);
    }
}

/// Nothing showed the note, so there is nothing else to go back to.
#[test]
fn a_folder_that_is_added_in_recovery_can_be_taken_back() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    let added = relink(&mut device, &note, [None, None], &[OTHER]);
    assert_eq!(added.primary_container_id, OTHER);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    assert_eq!(device.links(&note), [OTHER, HOME]);
    let back = relink(&mut device, &note, [None, None], &[]);
    assert!(back.changed);
    assert_eq!(back.linked_container_ids, NONE);
    assert_eq!(device.shown(&note), shown(&[], None));
}

/// Then the user has chosen that one, whatever the listing said before.
#[test]
fn a_note_that_is_moved_into_the_folder_that_hides_it_is_shown_there() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    let _ = relink(&mut device, &note, [None, Some(HOME)], &[]);
    let expected = [(Op::Link, HOME.to_owned())];
    assert_eq!(targets(&mut device, &note), expected);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    let waits = Disputed { attempts: 0 };
    assert_eq!(device.evidence(&note), [(HOME.to_owned(), waits)]);
}

/// A turn that replays its requests starts each time with the head from its start.
/// Another device can have moved the note since, and a sync have read that.
#[test]
fn a_refused_move_does_not_take_a_newer_head_back() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    device.move_to_other(&note);
    device.relinked(&mut note, Link, OTHER);
    device.relinked(&mut note, Unlink, HOME);
    device.read(&note, note.head());
    let from_its_start = note.heads[0].clone();
    device
        .lane
        .insert_verified_doc_projection(note.id.clone(), from_its_start);
    assert!(!send_move(&mut device, &note, refuses(403)));
    assert_eq!(device.links(&note), [OTHER]);
    // The next listing asks for the head, which ends the refused move.
    let _ = device.list(OTHER, &[note.row(note.head())], &[]);
    assert!(device.owes_read(&note));
}

/// Sends the move of `note`, and returns whether the server has taken it.
fn send_move(
    device: &mut Device,
    note: &Note,
    answer: impl FnMut(&HttpRequest) -> HttpResponse,
) -> bool {
    let (db, clock) = (&mut device.world.db, FixedClock(2_000));
    let lane = LocalIntentLane::DocumentPlacement;
    let waiting = get_local_intent(db, lane, &note.id).unwrap().unwrap();
    let mut http = DynamicMockHttp::new(answer);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut rng = SplitMixRng(3);
    let mut held = HeldProjectionCitations::default();
    let mut ports = crate::sync::MutationPorts::new(
        &mut device.lane,
        db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    replay_document_placement_intent(&mut ports, &waiting, &after(1)).unwrap()
}

/// The move waited for the second factor, and a listing had a tombstone meanwhile. The
/// server then refuses it for good, but not its head.
#[test]
fn a_move_that_is_refused_later_decides_a_tombstone_by_the_head_that_it_has_read() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    device.move_to_other(&note);
    let db = &mut device.world.db;
    park_move_as_denied(db, &note.id);
    let of_factor = r#"UPDATE "local_intents" SET failure_code = 'two_factor_required'"#;
    let _ = db.exec(&SqlQuery {
        sql: of_factor.to_owned(),
        bindings: Vec::new(),
    });
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    let waiting = Disputed { attempts: 0 };
    assert_eq!(device.evidence(&note), [(HOME.to_owned(), waiting)]);
    let db = &mut device.world.db;
    assert_eq!(wake_two_factor_denied_intents(db, &after(0)).unwrap(), 1);
    let head = heads_of(&[&note]);
    let is_sent = send_move(&mut device, &note, |request| {
        if request.url.ends_with("/documents/writer-projections/query") {
            return head(request);
        }
        refuses(403)(request)
    });
    assert!(!is_sent);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    let named = Disputed { attempts: 1 };
    assert_eq!(device.evidence(&note), [(HOME.to_owned(), named)]);
}

/// The user moves a note out of Recovery, and the server refuses that. The head in
/// memory is from before the tombstone, so the note goes back there until a newer one is
/// read.
#[test]
fn a_tombstone_outlives_an_own_move_that_is_refused() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    let head = note.head().clone();
    device
        .lane
        .prime_verified_doc_projection(note.id.clone(), head);
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    device.relinked(&mut note, Link, OTHER);
    device.relinked(&mut note, Unlink, HOME);
    device.move_to_other(&note);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    // It is no use to ask while the move waits.
    let run = device.run(0, refuses(403));
    assert_eq!(run.asked(), [] as [Vec<String>; 0]);
    assert_eq!(run.outcome().next_due_in_ms, Some(15 * 60_000));
    assert!(!send_move(&mut device, &note, refuses(403)));
    assert_eq!(device.shown(&note), shown(&[], None));
    let run = device.run(0, heads_of(&[&note]));
    assert_eq!(run.asked(), [["doc-1"]]);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    assert_eq!(device.evidence(&note), []);
}

/// A note that a listing has hidden, and that the user has moved to another folder.
fn moved_out_of_recovery() -> (Device, Note) {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    device.move_to_other(&note);
    (device, note)
}

/// The server takes the move, and its head no longer names the folder. That ends the
/// tombstone without another read.
#[test]
fn a_tombstone_costs_no_read_after_an_own_move() {
    let (mut device, note) = moved_out_of_recovery();
    let own = is_accepted(&mut device, &note);
    let run = device.run(0, answers(vec![(note.id.clone(), Ok(own))]));
    assert_eq!(run.asked(), [] as [Vec<String>; 0]);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    assert_eq!(device.evidence(&note), []);
}

/// The user moves a note out of Recovery, and takes that back. The head that settles this
/// still names the folder, but can be older than what the listing said.
#[test]
fn a_tombstone_outlives_an_own_move_that_is_taken_back() {
    let (mut device, note) = moved_out_of_recovery();
    let taken_back = r#"UPDATE "local_intents" SET hold_kind = 'cancelled', hold_since = '2026'"#;
    let _ = device.world.db.exec(&SqlQuery {
        sql: taken_back.to_owned(),
        bindings: Vec::new(),
    });
    let run = device.run(0, refuses(403));
    assert_eq!(run.asked(), [] as [Vec<String>; 0]);
    assert!(send_move(&mut device, &note, heads_of(&[&note])));
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    let named = Disputed { attempts: 1 };
    assert_eq!(device.evidence(&note), [(HOME.to_owned(), named)]);
}
