//! The head of a note decides about a listed removal, and only an answer counts.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpRequest, PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort,
};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, save_tombstone_hold,
};
use tearleads_core::canonical::StringSet;

use super::change_fixture::send_change;
use super::evidence::PlacementEvidence::{Disputed, Hidden};
use super::fixtures::{
    Device, HOME, NONE, Note, OTHER, after, answers, heads_of, list_into, refuses, shown,
};
use super::step_held_placements::HeldPlacementStep;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::document_link_set::DocumentLinkSetOp::{Link, Unlink};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::step_projection_checkpoints::advance_document_manifest_checkpoint;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::transport::lane_ports::SyncLanePorts;
use crate::test_support::FixedClock;
use tearleads_sqlite::NativeSqliteConnection;

const MINUTE_MS: u64 = 60 * 1000;

/// A device with a note in [`HOME`] that a listing has hidden there.
fn hidden() -> (Device, Note) {
    let mut device = Device::new();
    let note = device.note("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    assert_eq!(device.shown(&note), shown(&[], None));
    (device, note)
}

#[test]
fn a_head_that_leaves_the_folder_out_takes_the_note_away_with_one_request() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    // The lane has the head from before the move in memory.
    let old = note.head().clone();
    device
        .lane
        .prime_verified_doc_projection(note.id.clone(), old);
    device.relinked(&mut note, Link, OTHER);
    device.relinked(&mut note, Unlink, HOME);
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    let run = device.run(0, heads_of(&[&note]));
    assert_eq!(run.asked(), [["doc-1"]]);
    assert_eq!(run.outcome().settled_document_ids, ["doc-1"]);
    assert_eq!(run.outcome().next_due_in_ms, None);
    assert_eq!(device.links(&note), [OTHER]);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    assert_eq!(device.evidence(&note), []);
    // Opening the note uses the head that the lane has read.
    let db = &mut device.world.db;
    device.lane.forget_stale_document_head(db, "doc-1");
    let kept = device.lane.cached_verified_doc_projection("doc-1");
    let hash = "/documentManifest/manifestHash";
    assert_eq!(kept.unwrap().pointer(hash), note.head().pointer(hash));

    // The new folder lists the note, which costs nothing any more.
    let listed = device.list(OTHER, &[note.row(note.head())], &[]);
    assert_eq!(listed.discovered_document_ids, NONE);
    assert_eq!(device.run(0, refuses(500)).asked(), [] as [Vec<String>; 0]);
}

#[test]
fn a_head_that_names_the_folder_shows_the_note_and_is_asked_again_later() {
    let (mut device, note) = hidden();
    let run = device.run(0, heads_of(&[&note]));
    assert_eq!(run.asked(), [["doc-1"]]);
    assert_eq!(run.outcome().next_due_in_ms, Some(15 * MINUTE_MS));
    let in_home = shown(&[HOME], Some(HOME));
    assert_eq!(device.shown(&note), in_home);

    let too_early = device.run(14, heads_of(&[&note]));
    assert_eq!(too_early.asked(), [] as [Vec<String>; 0]);
    assert_eq!(too_early.outcome().next_due_in_ms, Some(MINUTE_MS));
    // Once a head has named the folder, no refusal hides the note there again.
    let again = device.run(15, refuses(403));
    assert_eq!(again.asked(), [["doc-1"]]);
    assert_eq!(again.outcome().next_due_in_ms, Some(30 * MINUTE_MS));
    assert_eq!(device.shown(&note), in_home);
    assert_eq!(
        device.evidence(&note),
        [(HOME.to_owned(), Disputed { attempts: 2 })]
    );
}

#[test]
fn a_refused_head_leaves_the_note_in_recovery_until_it_can_be_read() {
    for status in [403, 404, 409] {
        let (mut device, note) = hidden();
        let level = device.record(&note).effective_access_level;
        let run = device.run(0, refuses(status));
        assert_eq!(run.asked(), [["doc-1"]], "{status}");
        assert_eq!(run.outcome().retry, None, "{status}");
        assert_eq!(run.outcome().next_due_in_ms, Some(15 * MINUTE_MS));
        assert_eq!(device.shown(&note), shown(&[], None), "{status}");
        assert_eq!(device.links(&note), [HOME], "{status}");
        assert_eq!(device.record(&note).effective_access_level, level);
        assert_eq!(
            device.evidence(&note),
            [(HOME.to_owned(), Hidden { attempts: 1 })]
        );

        let too_early = device.run(14, refuses(status));
        assert_eq!(too_early.asked(), [] as [Vec<String>; 0], "{status}");
        let readable = device.run(15, heads_of(&[&note]));
        assert_eq!(readable.asked(), [["doc-1"]], "{status}");
        assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)), "{status}");
    }
}

#[test]
fn a_head_that_is_never_served_is_asked_for_eight_times() {
    let (mut device, note) = hidden();
    let (mut minutes, mut requests) = (0, 0);
    loop {
        let run = device.run(minutes, refuses(403));
        requests += run.requests.len();
        let Some(wait) = run.outcome().next_due_in_ms else {
            break;
        };
        minutes += u32::try_from(wait / MINUTE_MS).unwrap();
    }
    assert_eq!((requests, minutes), (8, 15 * 127));
    let later = device.run(20 * 1_440, refuses(403));
    assert_eq!(later.asked(), [] as [Vec<String>; 0]);
    assert_eq!(device.links(&note), [HOME]);
    // To open the note asks all the same, and so does a new tombstone.
    assert!(super::asks_when_opened(&mut device.world.db, &note.id).unwrap());
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 1)]);
    let again = device.run(0, heads_of(&[&note]));
    assert_eq!(again.asked(), [["doc-1"]]);
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
}

#[test]
fn no_answer_leaves_everything_as_it_is_and_the_lane_runs_again() {
    for status in [401, 408, 429, 500, 503] {
        let (mut device, note) = hidden();
        let run = device.run(0, refuses(status));
        assert!(run.outcome().retry.is_some(), "{status}");
        assert_eq!(
            device.evidence(&note),
            [(HOME.to_owned(), Hidden { attempts: 0 })],
            "{status}"
        );
        // It is due at once, after the pause of the lane.
        assert_eq!(run.outcome().next_due_in_ms, Some(0), "{status}");
        let _ = device.run(0, heads_of(&[&note]));
        assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)), "{status}");
    }
}

#[test]
fn a_refused_head_stops_none_of_the_other_32() {
    let mut device = Device::new();
    let mut notes = Vec::new();
    for n in 0..33 {
        let mut note = device.note_in_both(&format!("doc-{n:02}"));
        device.relinked(&mut note, Unlink, HOME);
        notes.push(note);
    }
    let gone = Vec::from_iter(notes.iter().map(|note| note.tombstone(HOME, 0)));
    let listed = device.list(HOME, &[], &gone);
    assert_eq!(listed.unplaced_document_ids.len(), 33);

    let heads = notes.iter().enumerate().map(|(n, note)| {
        let answer = if n == 0 {
            Err(403)
        } else {
            Ok(note.head().clone())
        };
        (note.id.clone(), answer)
    });
    let server = answers(heads.collect());
    let first = device.run(0, &server);
    assert_eq!(first.outcome().next_due_in_ms, Some(0));
    let second = device.run(0, &server);
    let sizes = [&first, &second].map(|run| Vec::from_iter(run.asked().iter().map(Vec::len)));
    assert_eq!(sizes, [[32], [1]]);
    assert_eq!(second.outcome().next_due_in_ms, Some(15 * MINUTE_MS));
    for note in &notes[1..] {
        assert_eq!(device.links(note), [OTHER], "{}", note.id);
        assert_eq!(device.evidence(note), [], "{}", note.id);
    }
    assert_eq!(device.links(&notes[0]), [OTHER, HOME]);
    assert_eq!(device.shown(&notes[0]), shown(&[OTHER], Some(OTHER)));
}

/// A head only counts if it is signed, about this note and not older than the
/// verified one.
#[test]
fn a_head_that_proves_nothing_counts_as_a_refusal() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    let other = device.unread_note("doc-2");
    let older = note.head().clone();
    device.relinked(&mut note, Link, OTHER);
    device.read(&note, note.head());
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);

    let genuine = heads_of(&[&note]);
    let signature_of_another = |request: &HttpRequest| {
        let mut body: Value = serde_json::from_slice(&genuine(request).body).unwrap();
        let hash = Note::hash_of(note.head());
        let signature = &mut body["bundles"][hash]["event"]["event"]["signature"];
        assert!(signature.is_string());
        *signature = older["documentManifest"]["event"]["event"]["signature"].clone();
        assert!(signature.is_string());
        json_resp(200, &body)
    };
    let another_note = |request: &HttpRequest| {
        let request = HttpRequest {
            body: serde_json::to_vec(&json!({ "documentIds": ["doc-2"] })).unwrap(),
            ..request.clone()
        };
        let mut body: Value = serde_json::from_slice(&heads_of(&[&other])(&request).body).unwrap();
        body["results"][0]["documentId"] = json!("doc-1");
        json_resp(200, &body)
    };
    let older_head = answers(vec![("doc-1".to_owned(), Ok(older.clone()))]);
    let nothing = answers(Vec::new());
    let mut minutes = 0;
    for (attempts, label) in (1..).zip(["signature", "another note", "older", "nothing"]) {
        let run = match label {
            "signature" => device.run(minutes, signature_of_another),
            "another note" => device.run(minutes, another_note),
            "older" => device.run(minutes, &older_head),
            _ => device.run(minutes, &nothing),
        };
        assert_eq!(run.outcome().retry, None, "{label}");
        assert_eq!(
            device.evidence(&note),
            [(HOME.to_owned(), Hidden { attempts })],
            "{label}"
        );
        assert_eq!(device.links(&note), [OTHER, HOME], "{label}");
        let wait = run.outcome().next_due_in_ms.unwrap();
        minutes += u32::try_from(wait / MINUTE_MS).unwrap();
    }
}

/// The answer to a read can be older than a change that this device made meanwhile.
#[test]
fn an_own_link_made_during_the_read_survives_it() {
    let (mut device, mut note) = hidden();
    let folders = device.folders();
    let older = answers(vec![(note.id.clone(), Ok(note.head().clone()))]);
    let steps = Cell::new(0);
    let run = device.run_beside(&StringSet::new(), 0, older, |db, lane| {
        steps.set(steps.get() + 1);
        // The first step has sent the query, and the second one takes the answer.
        if steps.get() == 2 {
            send_change(lane, db, &folders, &mut note, Link, OTHER);
        }
    });
    assert_eq!(run.asked(), [["doc-1"], ["doc-1"]]);
    assert_eq!(device.shown(&note).folders, [OTHER, HOME]);
    assert_eq!(device.evidence(&note), []);
    let row = device.record(&note);
    let head = Note::hash_of(note.head());
    assert_eq!(row.access_state_hash.as_deref(), Some(head));
}

/// Another operation can verify a newer head before the answer is taken.
#[test]
fn a_head_that_is_overtaken_during_the_read_is_asked_for_once_more() {
    let (mut device, mut note) = hidden();
    let older = answers(vec![(note.id.clone(), Ok(note.head().clone()))]);
    device.relinked(&mut note, Link, OTHER);
    let newer = heads_of(&[&note]);
    let (asked, steps) = (Cell::new(0), Cell::new(0));
    let serve = |request: &HttpRequest| {
        asked.set(asked.get() + 1);
        if asked.get() == 1 {
            older(request)
        } else {
            newer(request)
        }
    };
    let run = device.run_beside(&StringSet::new(), 0, serve, |db, lane| {
        steps.set(steps.get() + 1);
        if steps.get() == 2 {
            advance_document_manifest_checkpoint(
                db,
                crate::sync::ServedProjectionRef::from_wire(note.head()),
                None,
                true,
                &after(0),
            )
            .unwrap();
            lane.note_trust_commit();
        }
    });
    assert_eq!(run.asked(), [["doc-1"], ["doc-1"]]);
    assert_eq!(run.outcome().retry, None);
    assert_eq!(device.shown(&note).folders, [OTHER, HOME]);
}

/// The copy that a listing made of a new note can leave a hold behind when the note's
/// own create, which the user has moved since, turns out to have arrived.
#[test]
fn a_hold_from_before_an_own_move_hides_nothing_and_waits_unread() {
    let mut device = Device::new();
    let note = device.note("doc-1");
    device.move_to_other(&note);
    let hold = ContainerDocumentTombstoneHold {
        document_id: note.id.clone(),
        container_id: OTHER.to_owned(),
        tombstoned_at: after(0),
        attempts: 0,
        hidden: true,
        updated_at: after(0),
    };
    save_tombstone_hold(&mut device.world.db, &hold).unwrap();
    // The head that is read to send the move does not know the new folder yet.
    device.settle(&note, note.head());
    let left = [(OTHER.to_owned(), Hidden { attempts: 0 })];
    assert_eq!(device.evidence(&note), left);
    let run = device.run(0, refuses(403));
    assert_eq!(run.asked(), [] as [Vec<String>; 0]);
    let waits = [(OTHER.to_owned(), Disputed { attempts: 0 })];
    assert_eq!(device.evidence(&note), waits);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
}

#[test]
fn a_note_that_the_user_moves_meanwhile_is_not_read() {
    let (mut device, note) = hidden();
    device.move_to_other(&note);
    let run = device.run(0, refuses(403));
    assert_eq!(run.asked(), [] as [Vec<String>; 0]);
    assert_eq!(run.outcome().next_due_in_ms, Some(15 * MINUTE_MS));
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    // The folder that the user has left still lists the note, which ends the tombstone.
    // Once more, and it is one that could claim the note, but the move decides alone.
    for _ in 0..2 {
        let listed = device.list(HOME, &[note.row(note.head())], &[]);
        assert_eq!(listed.unplaced_document_ids, NONE);
        assert_eq!(device.evidence(&note), []);
    }
}

#[test]
fn a_note_of_a_paused_organization_waits_for_the_resume() {
    let (mut device, note) = hidden();
    let paused = StringSet::from_iter([device.world.alice.author.organization_id.clone()]);
    let run = device.run_beside(&paused, 0, refuses(500), |_, _| ());
    assert_eq!(run.asked(), [] as [Vec<String>; 0]);
    assert!(run.outcome().paused);
    assert_eq!(run.outcome().next_due_in_ms, None);
    let resumed = device.run(0, heads_of(&[&note]));
    assert_eq!(resumed.asked(), [["doc-1"]]);
}

#[test]
fn a_later_read_in_a_paused_organization_sets_no_timer() {
    let (mut device, note) = hidden();
    let _ = device.run(0, refuses(403));
    let paused = StringSet::from_iter([device.world.alice.author.organization_id.clone()]);
    let run = device.run_beside(&paused, 1, refuses(500), |_, _| ());
    assert_eq!(run.asked(), [] as [Vec<String>; 0]);
    assert_eq!(run.outcome().next_due_in_ms, None);
    // The resume starts the lane again, which finds the time of the next read.
    assert!(run.outcome().paused);
    let resumed = device.run(1, refuses(500));
    assert_eq!(resumed.outcome().next_due_in_ms, Some(14 * MINUTE_MS));
    let _ = device.run(15, heads_of(&[&note]));
    assert_eq!(device.shown(&note), shown(&[HOME], Some(HOME)));
}

#[test]
fn a_hold_on_a_folder_that_a_head_has_taken_away_is_forgotten() {
    let mut device = Device::new();
    let mut note = device.note_in_both("doc-1");
    let _ = device.list(HOME, &[], &[note.tombstone(HOME, 0)]);
    device.relinked(&mut note, Unlink, HOME);
    // The note was synced for another reason first.
    device.read(&note, note.head());
    let run = device.run(0, refuses(500));
    assert_eq!(run.asked(), [] as [Vec<String>; 0]);
    assert_eq!(device.evidence(&note), []);
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
}

/// Remembers which rows of `documents` were read by the server's id.
struct LookedUp<'a> {
    db: &'a mut NativeSqliteConnection,
    ids: Vec<String>,
}

impl StoragePort for LookedUp<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.contains(r#"FROM "documents""#) {
            let ids = query.bindings.iter().filter_map(|value| match value {
                SqlValue::Text(id) if id.starts_with("doc-") => Some(id.clone()),
                _ => None,
            });
            self.ids.extend(ids);
        }
        self.db.exec(query)
    }

    fn exec_many(&mut self, sql: &str, batch: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        self.db.exec_many(sql, batch)
    }
}

/// One run reads 32 heads. It does not look at the notes after those, but a further
/// folder of one of the 32 belongs to the same read.
#[test]
fn a_run_looks_up_only_the_notes_that_it_asks_for() {
    let mut device = Device::new();
    let first = device.note_in_both("doc-00");
    let _ = device.list(OTHER, &[], &[first.tombstone(OTHER, 0)]);
    // One refusal later, that hold comes after all new ones.
    let _ = device.run(0, refuses(403));
    let mut gone = vec![first.tombstone(HOME, 0)];
    for n in 1..40 {
        gone.push(device.note(&format!("doc-{n:02}")).tombstone(HOME, 0));
    }
    let _ = device.list(HOME, &[], &gone);
    let mut http = DynamicMockHttp::new(refuses(403));
    let mut storage = LookedUp {
        db: &mut device.world.db,
        ids: Vec::new(),
    };
    let mut step = HeldPlacementStep::new(StringSet::new());
    let mut looked_up = None;
    let _ = run_step_machine_blocking(
        &mut device.lane,
        &mut SyncLanePorts::new(
            &mut storage,
            &mut authed_mock_client(&mut http, &FixedClock(2_000)),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xB0B),
            &mut HeldProjectionCitations::default(),
        ),
        &after(15),
        |deps, incoming| {
            if incoming.is_some() && looked_up.is_none() {
                looked_up = Some(deps.storage.ids.clone());
            }
            step.step(deps, incoming)
        },
    )
    .unwrap();
    assert_eq!(http.requests.len(), 1);
    let mut looked_up = looked_up.unwrap();
    looked_up.sort_unstable();
    looked_up.dedup();
    assert_eq!(looked_up.len(), 32, "{looked_up:?}");
    let refused = |folder: &str, attempts| (folder.to_owned(), Hidden { attempts });
    let holds = [refused(HOME, 1), refused(OTHER, 2)];
    assert_eq!(device.evidence(&first), holds);
}

/// The clock was set back after the listing. The head was still asked for after it.
#[test]
fn a_clock_that_was_set_back_delays_no_answer() {
    let mut device = Device::new();
    let mut note = device.note("doc-1");
    device.relinked(&mut note, Link, OTHER);
    device.relinked(&mut note, Unlink, HOME);
    let tomb = [note.tombstone(HOME, 0)];
    let _ = list_into(&mut device.world.db, HOME, &[], &tomb, 5);
    let _ = device.run(0, heads_of(&[&note]));
    assert_eq!(device.shown(&note), shown(&[OTHER], Some(OTHER)));
    assert_eq!(device.evidence(&note), []);
}
