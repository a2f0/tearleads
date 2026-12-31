//! What happens on this device while the head of a note is on the way.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::documents::{
    delete_document_local_records, find_document_by_server_id,
};
use tearleads_client::repos::tombstone_holds::{
    delete_tombstone_holds_of_document, list_tombstone_holds_of_document, save_tombstone_hold,
};
use tearleads_core::canonical::StringSet;

use super::evidence::{MAX_REFUSED_HEAD_READS, PlacementEvidence};
use super::fixtures::{
    Device, HOME, Note, OTHER, after, answers, heads_of, list_into, refuses, shown, takes_text,
};
use super::parse::KnownHoldsHead;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::document_link_set::DocumentLinkSetOp::{Link, Unlink};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::purge_placement::{DocumentPurgeOutcome, ExpectedPurgePlacement};
use crate::sync::runner::executor_doc_adopt_tests::park_move_as_denied;
use crate::sync::runner::executor_doc_purge::sync_document_links;
use crate::sync::step_doc::DocumentSyncStepMachine;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::FixedClock;

const HEADS: &str = "/documents/writer-projections/query";

/// A server that still has the first head of `note`.
fn lagging(note: &Note) -> impl Fn(&HttpRequest) -> HttpResponse + use<> {
    serving(note, &note.heads[0])
}

/// A server that has `head`, and nothing new in `note`.
fn serving(note: &Note, head: &Value) -> impl Fn(&HttpRequest) -> HttpResponse + use<> {
    let head = answers(vec![(note.id.clone(), Ok(head.clone()))]);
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
            sync_document_links(
                db,
                &note.local_id,
                &note.id,
                crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(
                    &note.heads[0],
                ),
                &after(0),
            )
            .unwrap();
        } else {
            if case == "refused move" {
                device.move_to_other(&note);
                park_move_as_denied(&mut device.world.db, "doc-1");
            }
            let mut list = before_the_answer(|db| {
                let _ = list_into(db, HOME, &[], &gone, 1);
            });
            let asked = device.sync_beside(&note, lagging(&note), |db, _| list(db));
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

/// The server can refuse that head for a while. The refused move waits for it.
#[test]
fn the_lane_asks_again_for_the_head_of_a_refused_move() {
    for status in [403, 404] {
        let mut device = Device::new();
        let note = device.note("doc-1");
        device.move_to_other(&note);
        park_move_as_denied(&mut device.world.db, "doc-1");
        let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
        let run = device.run(0, refuses(status));
        assert_eq!(run.asked(), [["doc-1"]], "{status}");
        assert_eq!(run.outcome().next_due_in_ms, Some(15 * 60_000), "{status}");
        let disputed = PlacementEvidence::Disputed { attempts: 1 };
        assert_eq!(device.evidence(&note), [(HOME.to_owned(), disputed)]);
        let run = device.run(15, heads_of(&[&note]));
        assert_eq!(run.asked(), [["doc-1"]], "{status}");
        assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)), "{status}");
    }
}

/// Reads the heads of `first` and `note` together, which leaves that of `note` in memory.
fn read_ahead(device: &mut Device, first: &Note, note: &Note) {
    let mut http = DynamicMockHttp::new(heads_of(&[first, note]));
    let along = vec![note.id.clone()];
    let mut read = FetchVerifiedProjectionStep::document_batch(first.id.clone(), along);
    let mut warmed_users = StringSet::new();
    let _ = run_step_machine_blocking(
        &mut device.lane,
        &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
            &mut device.world.db,
            &mut authed_mock_client(&mut http, &FixedClock(2_000)),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xB0B),
            &mut HeldProjectionCitations::default(),
        ),
        &after(0),
        |deps, incoming| read.step(deps, incoming, &mut warmed_users),
    )
    .unwrap();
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
    read_ahead(&mut device, &first, &note);
    let asked = device.sync_beside(&note, takes_text(&note), |_, _| {});
    assert_eq!(asked, ["/documents/doc-2/sync"]);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    assert_eq!(device.evidence(&note), []);
}

/// The user signs in again, and the new session starts with the memory of the last one.
#[test]
fn a_head_in_memory_answers_the_same_in_the_next_session() {
    let (mut device, _, note) = knows_a_tombstone();
    let last = std::mem::replace(&mut device.lane, lane_of(&device.world.alice));
    device.lane.carry_over_caches_from(&last);
    let asked = device.sync_beside(&note, takes_text(&note), |_, _| {});
    assert_eq!(asked, ["/documents/doc-2/sync"]);
    let disputed = PlacementEvidence::Disputed { attempts: 1 };
    assert_eq!(device.evidence(&note), [(HOME.to_owned(), disputed)]);
}

/// A live update empties the memory, or other heads fill it, while a sync goes on that
/// has its head already. The lane has given up on the note, and the user has opened it.
#[test]
fn a_head_answers_a_tombstone_whatever_happens_to_the_memory() {
    for (path, forget) in FORGETTING {
        // While the head is on the way, and while the text is.
        for step in [2, 3] {
            let mut device = Device::new();
            let note = moved_away(&mut device);
            let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
            use_up_the_reads(&mut device, &note);
            let mut steps = 0;
            let asked = device.sync_beside(&note, serving(&note, note.head()), |_, lane| {
                steps += 1;
                if steps == step {
                    forget(lane);
                }
            });
            assert_eq!(asked, [HEADS, "/documents/doc-2/sync"], "{path}");
            let place = shown(&[OTHER], Some(OTHER));
            assert_eq!(device.shown(&note), place, "{path}, {step}");
            assert_eq!(device.evidence(&note), [], "{path}, {step}");
        }
    }
}

/// The server can ask a sync to read the head again. The first one was older than the
/// tombstone, and the second one is not.
#[test]
fn a_head_that_a_sync_reads_again_answers_what_has_come_since_the_first() {
    for (path, forget) in FORGETTING {
        let mut device = Device::new();
        let note = moved_away(&mut device);
        let gone = [note.tombstone(HOME, 0)];
        let (older, newer) = (lagging(&note), serving(&note, note.head()));
        let mut answered = 0;
        let mut steps = 0;
        let asked = device.sync_beside(
            &note,
            |request| {
                answered += 1;
                match answered {
                    1 => older(request),
                    2 => status_resp(
                        409,
                        &json!({ "error": "stale", "code": "document_sync_state_stale" }),
                    ),
                    _ => newer(request),
                }
            },
            |db, lane| {
                steps += 1;
                if steps == 3 {
                    let _ = list_into(db, HOME, &[], &gone, 0);
                } else if steps == 5 {
                    forget(lane);
                }
            },
        );
        let text = "/documents/doc-2/sync";
        assert_eq!(asked, [HEADS, text, HEADS, text], "{path}");
        let place = shown(&[OTHER], Some(OTHER));
        assert_eq!(device.shown(&note), place, "{path}");
        assert_eq!(device.evidence(&note), [], "{path}");
    }
}

/// A note that another device has moved from [`HOME`] to [`OTHER`].
fn moved_away(device: &mut Device) -> Note {
    let mut note = device.note("doc-2");
    device.relinked(&mut note, Link, OTHER);
    device.relinked(&mut note, Unlink, HOME);
    note
}

/// The server has refused the head of `note` so often that the lane asks no more.
fn use_up_the_reads(device: &mut Device, note: &Note) {
    let db = &mut device.world.db;
    for mut hold in list_tombstone_holds_of_document(db, &note.id).unwrap() {
        hold.attempts = MAX_REFUSED_HEAD_READS;
        save_tombstone_hold(db, &hold).unwrap();
    }
}

/// A device that has read the head of a note ahead, after a tombstone about it.
fn knows_a_tombstone() -> (Device, Note, Note) {
    let mut device = Device::new();
    let (first, note) = (device.note("doc-1"), device.note("doc-2"));
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    read_ahead(&mut device, &first, &note);
    (device, first, note)
}

/// Whether some head of `note` in memory answers the tombstone that is stored.
fn answers_the_tombstone(device: &mut Device, note: &Note) -> bool {
    let holds = list_tombstone_holds_of_document(&mut device.world.db, &note.id).unwrap();
    assert_eq!(holds.len(), 1);
    let lane = &device.lane;
    let heads = [
        &lane.prefetched_doc_projections,
        &lane.verified_doc_projections,
    ];
    let mut heads = heads.into_iter().filter_map(|heads| heads.get(&note.id));
    heads.any(|head| KnownHoldsHead::from_verified(head).may_answer(&holds[0]))
}

/// The same tombstone can come again after the newest head was asked for.
#[test]
fn a_newer_query_ends_what_an_older_one_knew() {
    let (mut device, first, note) = knows_a_tombstone();
    assert!(answers_the_tombstone(&mut device, &note));
    let db = &mut device.world.db;
    let holds = list_tombstone_holds_of_document(db, &note.id).unwrap();
    delete_tombstone_holds_of_document(db, &note.id).unwrap();
    read_ahead(&mut device, &first, &note);
    save_tombstone_hold(&mut device.world.db, &holds[0]).unwrap();
    assert!(!answers_the_tombstone(&mut device, &note));
}

/// How a head leaves the memory, and what that is called.
type Forgetting = (&'static str, fn(&mut DefaultSyncLaneExecutor));

const FORGETTING: [Forgetting; 5] = [
    ("contradicted", |lane| lane.forget_document_head("doc-2")),
    ("changed", |lane| {
        lane.evict_document_projections(&StringSet::from_iter(["doc-2".to_owned()]));
    }),
    ("changed folder", |lane| {
        lane.evict_container_projections(&StringSet::from_iter([HOME.to_owned()]));
    }),
    (
        "everything",
        DefaultSyncLaneExecutor::clear_prefetched_doc_caches,
    ),
    ("too many", |lane| {
        let _ = lane.prefetched_doc_projections.remove("doc-2");
        lane.insert_verified_doc_projection("doc-2".to_owned(), json!({}));
        for n in 0..64 {
            lane.insert_verified_doc_projection(format!("doc-{n}-more"), json!({}));
        }
    }),
];

#[test]
fn a_head_that_is_gone_from_memory_leaves_no_known_tombstone() {
    for (path, forget) in FORGETTING {
        let (mut device, _, note) = knows_a_tombstone();
        forget(&mut device.lane);
        assert!(!answers_the_tombstone(&mut device, &note), "{path}");
    }
    // The one for the next sync is still there.
    let (mut device, _, note) = knows_a_tombstone();
    device.lane.remove_verified_doc_projection(&note.id);
    assert!(answers_the_tombstone(&mut device, &note));
}

/// A sync can fail between two pages. The first one is stored then, and no head has
/// decided anything.
#[test]
fn a_page_does_not_show_a_note_where_it_is_hidden() {
    for folders in [&[][..], &[OTHER]] {
        let mut device = Device::new();
        let mut note = if folders.is_empty() {
            device.note("doc-1")
        } else {
            device.note_in_both("doc-1")
        };
        if !folders.is_empty() {
            device.relinked(&mut note, Unlink, OTHER);
        }
        // The server has sent this head before the tombstone.
        let (gone, heads) = ([note.tombstone(HOME, 1)], heads_of(&[&note]));
        let mut list = before_the_answer(|db| {
            let _ = list_into(db, HOME, &[], &gone, 1);
        });
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if request.url.ends_with(HEADS) {
                return heads(request);
            }
            let asked: Value = serde_json::from_slice(&request.body).unwrap();
            if asked.get("pullCursor").is_some_and(Value::is_string) {
                return status_resp(500, &json!({ "error": "later" }));
            }
            json_resp(
                200,
                &json!({
                    "documentId": "doc-1", "commitLsn": "0/0", "commitLsnMode": "untracked",
                    "acceptedOutgoingUpdateIds": [], "contentKeyBundles": [], "updates": [],
                    "pullPage": {
                        "hasMore": true, "nextCursor": "page-2",
                        "throughUpdateCount": 0, "throughUpdateId": null,
                    },
                }),
            )
        });
        let mut step = DocumentSyncStepMachine::new("documents", &*note.local_id, &*note.id);
        let synced = run_step_machine_blocking(
            &mut device.lane,
            &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
                &mut device.world.db,
                &mut authed_mock_client(&mut http, &FixedClock(2_000)),
                &PureRustBulkCrypto,
                &mut SplitMixRng(0xB0B),
                &mut HeldProjectionCitations::default(),
            ),
            &after(0),
            |deps, incoming| {
                list(deps.storage);
                step.step(deps, incoming)
            },
        );
        assert!(synced.is_err());
        assert_eq!(http.requests.len(), 3, "the head and two pages");
        assert_eq!(
            device.shown(&note),
            shown(folders, folders.first().copied())
        );
    }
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
            let now = after(0);
            let outcome = device.lane.purge_document(
                db,
                &mut authed_mock_client(&mut http, &clock),
                &mut SplitMixRng(3),
                &mut HeldProjectionCitations::default(),
                crate::sync::coordinator::DocumentSyncTarget::new(
                    "documents",
                    &note.local_id,
                    &note.id,
                    &now,
                ),
                &selected,
            );
            assert!(matches!(outcome.unwrap(), DocumentPurgeOutcome::Kept));
        }
        assert_eq!(device.links(&note), [] as [&str; 0], "{reader}");
        assert_eq!(device.evidence(&note), [], "{reader}");
    }
}
