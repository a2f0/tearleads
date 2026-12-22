//! What happens on this device while the head of a note is on the way.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::documents::{
    delete_document_local_records, find_document_by_server_id,
};

use tearleads_core::canonical::StringSet;

use super::fixtures::{
    Device, HOME, Note, OTHER, after, answers, heads_of, list_into, shown, takes_text,
};
use crate::blobs::PureRustBulkCrypto;

use crate::sync::document_link_set::DocumentLinkSetOp::{Link, Unlink};
use crate::sync::executor_doc_adopt_tests::park_move_as_denied;
use crate::sync::executor_doc_purge::sync_document_links;
use crate::sync::projections_citations::HeldProjectionCitations;
use crate::sync::purge_placement::{DocumentPurgeOutcome, ExpectedPurgePlacement};
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::step_projection::FetchVerifiedProjectionStep;
use crate::sync_container_test_helpers::{DynamicMockHttp, SplitMixRng, authed_mock_client};
use crate::test_support::FixedClock;

const HEADS: &str = "/documents/writer-projections/query";

/// A server that still has the first head of `note`.
fn lagging(note: &Note) -> impl Fn(&HttpRequest) -> HttpResponse + use<> {
    let head = answers(vec![(note.id.clone(), Ok(note.heads[0].clone()))]);
    let text = takes_text(note);
    move |request| {
        if request.url.ends_with(HEADS) {
            return head(request);
        }
        text(request)
    }
}

/// Runs `during` once, when the first request has been sent and before its answer.
fn before_the_answer<T: ?Sized>(during: impl Fn(&mut T)) -> impl FnMut(&mut T) {
    let mut steps = 0;
    move |db| {
        steps += 1;
        if steps == 2 {
            during(db);
        }
    }
}

/// A head that the server has sent before the tombstone may be older than it. The
/// lane then reads another one.
#[test]
fn a_head_that_was_asked_for_before_a_tombstone_does_not_answer_it() {
    for case in ["read", "unread", "refused move", "deletion"] {
        let mut device = Device::new();
        let mut note = if case == "unread" {
            let mut note = device.unread_note("doc-1");
            let _ = device.list(HOME, &[note.row(note.head())], &[]);
            let db = &mut device.world.db;
            let found = find_document_by_server_id(db, "documents", "doc-1").unwrap();
            note.local_id = found.unwrap().local_id;
            note
        } else {
            device.note("doc-1")
        };
        device.relinked(&mut note, Link, OTHER);
        device.relinked(&mut note, Unlink, HOME);
        let gone = [note.tombstone(HOME, 1)];
        if case == "deletion" {
            // One that does not go ahead stores the head that it has read. It replays
            // its requests, with the time of its start.
            let db = &mut device.world.db;
            let _ = list_into(db, HOME, &[], &gone, 1);
            sync_document_links(db, &note.local_id, &note.id, &note.heads[0], &after(0)).unwrap();
        } else {
            if case == "refused move" {
                device.move_to_other(&note);
                park_move_as_denied(&mut device.world.db, "doc-1");
            }
            let list = before_the_answer(|db| {
                let _ = list_into(db, HOME, &[], &gone, 1);
            });
            let asked = device.sync_beside(&note, lagging(&note), list);
            assert!(asked[0].ends_with(HEADS), "{case}: {asked:?}");
        }
        assert_eq!(device.links(&note), [HOME], "{case}");

        let run = device.run(1, heads_of(&[&note]));
        assert_eq!(run.asked(), [["doc-1"]], "{case}");
        assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)), "{case}");
        assert_eq!(device.evidence(&note), [], "{case}");
    }
}

/// A refused move shows the note in another folder than the tombstone is about, so
/// there is no link there.
#[test]
fn the_lane_asks_for_the_head_of_a_refused_move() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    device.move_to_other(&note);
    park_move_as_denied(&mut device.world.db, "doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    assert_eq!(device.links(&note), [OTHER]);
    let run = device.run(0, heads_of(&[&note]));
    assert_eq!(run.asked(), [["doc-1"]]);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
}

/// A read of several heads leaves the others in memory. Those are as new as the first.
#[test]
fn a_head_that_was_read_along_after_the_tombstone_answers_it() {
    let mut device = Device::new();
    let first = device.note("doc-1");
    let mut note = device.note("doc-2");
    device.relinked(&mut note, Link, OTHER);
    device.relinked(&mut note, Unlink, HOME);
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    let mut http = DynamicMockHttp::new(heads_of(&[&first, &note]));
    let along = vec![note.id.clone()];
    let mut read = FetchVerifiedProjectionStep::document_batch(first.id.clone(), along);
    let mut warmed_users = StringSet::new();
    let _ = run_step_machine_blocking(
        &mut device.lane,
        &mut device.world.db,
        &mut authed_mock_client(&mut http, &FixedClock(2_000)),
        &PureRustBulkCrypto,
        &mut SplitMixRng(0xB0B),
        &mut HeldProjectionCitations::default(),
        &after(0),
        |deps, incoming| read.step(deps, incoming, &mut warmed_users),
    )
    .unwrap();
    let asked = device.sync_beside(&note, takes_text(&note), |_| {});
    assert_eq!(asked, ["/documents/doc-2/sync"]);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    assert_eq!(device.evidence(&note), []);
}

/// The lane reads a head for the holds that it has found.
#[test]
fn a_tombstone_during_the_read_of_the_lane_is_asked_about_again() {
    let mut device = Device::new();
    let mut note = device.note_in_both("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    let before = note.head().clone();
    device.relinked(&mut note, Unlink, HOME);
    device.relinked(&mut note, Link, HOME);
    device.relinked(&mut note, Unlink, OTHER);
    let steps = Cell::new(0);
    let older = answers(vec![(note.id.clone(), Ok(before))]);
    let run = device.run_beside(&StringSet::new(), 0, older, |db, _| {
        steps.set(steps.get() + 1);
        if steps.get() == 2 {
            let _ = list_into(db, OTHER, &[], &[note.tombstone(OTHER, 1)], 0);
        }
    });
    assert_eq!(run.asked(), [["doc-1"]]);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
    let run = device.run(0, heads_of(&[&note]));
    assert_eq!(run.asked(), [["doc-1"]]);
    assert_eq!(device.links(&note), [HOME]);
}

/// The user deletes the note while its head is on the way. Nothing may come back.
#[test]
fn a_note_that_is_deleted_during_the_read_leaves_nothing() {
    for reader in ["lane", "deletion"] {
        let mut device = Device::new();
        let note = device.note("doc-1");
        let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
        let delete = |db: &mut _| {
            assert!(delete_document_local_records(db, "documents", &note.local_id).unwrap());
        };
        if reader == "lane" {
            let steps = Cell::new(0);
            let run = device.run_beside(&StringSet::new(), 0, lagging(&note), |db, _| {
                steps.set(steps.get() + 1);
                if steps.get() == 2 {
                    delete(db);
                }
            });
            assert_eq!(run.asked(), [["doc-1"]]);
        } else {
            let (db, clock) = (&mut device.world.db, FixedClock(2_000));
            let selected = ExpectedPurgePlacement::document(db, &note.local_id, &note.id).unwrap();
            delete(db);
            let mut http = DynamicMockHttp::new(lagging(&note));
            let outcome = device.lane.purge_document(
                db,
                &mut authed_mock_client(&mut http, &clock),
                &mut SplitMixRng(3),
                &mut HeldProjectionCitations::default(),
                "documents",
                &note.local_id,
                &note.id,
                &selected,
                &after(0),
            );
            assert!(matches!(outcome.unwrap(), DocumentPurgeOutcome::Kept));
        }
        assert_eq!(device.links(&note), [] as [&str; 0], "{reader}");
        assert_eq!(device.evidence(&note), [], "{reader}");
    }
}
