//! A move of this device that the server refuses, or that the user takes back, and what
//! a listing has said about the note meanwhile.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, StoragePort};
use tearleads_client::repos::intent_ops::{get_local_intent, wake_two_factor_denied_intents};
use tearleads_client::repos::intents::LocalIntentLane;

use super::evidence::PlacementEvidence::Disputed;
use super::fixtures::{Device, HOME, Note, OTHER, after, answers, heads_of, refuses, shown};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::document_link_set::DocumentLinkSetOp::{Link, Unlink};
use crate::sync::document_link_set_helpers::replay_document_placement_intent;
use crate::sync::executor_doc_adopt_tests::park_move_as_denied;
use crate::sync::projections_citations::HeldProjectionCitations;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, status_resp,
};
use crate::test_support::FixedClock;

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
        .restore_verified_doc_projection_snapshot(note.id.clone(), from_its_start);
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
    replay_document_placement_intent(
        &mut device.lane,
        db,
        &mut authed_mock_client(&mut http, &clock),
        &PureRustBulkCrypto,
        &mut SplitMixRng(3),
        &mut HeldProjectionCitations::default(),
        &waiting,
        &after(1),
    )
    .unwrap()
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
/// memory is from before the tombstone, so the note goes back for now only.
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
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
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

/// The server takes the move. Its first head after that ends the tombstone.
#[test]
fn a_tombstone_costs_one_read_after_an_own_move() {
    let (mut device, note) = moved_out_of_recovery();
    let head = note.head().clone();
    device
        .lane
        .prime_verified_doc_projection(note.id.clone(), head);
    for plan in [&device.world.root, &device.world.other] {
        let folder = plan.writer_projection.clone();
        let id = folder["containerId"].as_str().unwrap().to_owned();
        device.lane.prime_verified_container_projection(id, folder);
    }
    assert!(send_move(&mut device, &note, |_| status_resp(
        200,
        &json!([])
    )));
    let own = device.lane.cached_verified_doc_projection(&note.id);
    let own = own.unwrap().clone();
    let run = device.run(0, answers(vec![(note.id.clone(), Ok(own))]));
    assert_eq!(run.asked(), [["doc-1"]]);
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
