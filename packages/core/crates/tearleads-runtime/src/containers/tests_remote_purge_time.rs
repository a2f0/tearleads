//! A run of a confirmed deletion is short, and ends by itself while its caller
//! still waits.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_engine::sync::mutations::purge_request_limit;

use crate::containers::tests_remote_purge::{CHILD, PARENT, TRASH};
use crate::containers::tests_remote_purge_continuation::{LargeTrash, move_home};
use crate::containers::tests_remote_purge_meanwhile::add_home;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::test_host::NativeCallbackHost;

#[path = "tests_remote_purge_messages.rs"]
mod messages;

/// How long the SDK waits for one run (`DEFAULT_WORKFLOW_TIMEOUT_MS`).
const CALLER_WAITS_MS: u64 = 30_000;

#[derive(Debug)]
struct Run {
    answers: u64,
    elapsed_ms: u64,
    purged: u64,
}

/// Empties a Trash with `count` documents while every answer takes `answer_ms`.
fn empty_slowly(count: usize, answer_ms: u64) -> Vec<Run> {
    let mut trash = LargeTrash::with(0, count);
    let mut runs = Vec::new();
    let mut continuation = Value::Null;
    loop {
        let answers = Cell::new(0);
        let wait = |host: &NativeCallbackHost, _: &mut WasmEngineState, _: &str| {
            host.advance_ms(answer_ms);
            answers.set(answers.get() + 1);
        };
        let (data, _) = trash.run_with(&continuation, None, Some(&wait));
        assert_eq!(data["keptDocumentCount"], 0, "{data}");
        runs.push(Run {
            answers: answers.get(),
            elapsed_ms: answers.get() * answer_ms,
            purged: data["purgedDocumentCount"].as_u64().unwrap(),
        });
        assert!(runs.len() <= count + 4, "no end: {runs:?}");
        if data["notReachedCount"] == 0 {
            assert!(!(0..count).any(|n| trash.is_shown(&format!("b-doomed-{n:03}"))));
            return runs;
        }
        continuation = data["continuation"].clone();
    }
}

#[test]
fn a_run_stays_short_because_each_answer_repeats_what_came_before() {
    let runs = empty_slowly(20, 0);
    assert!(runs.len() > 1, "{runs:?}");
    assert!(runs.iter().all(|run| run.answers <= 24), "{runs:?}");
}

#[test]
fn a_run_with_slow_answers_hands_the_rest_back_in_time() {
    let runs = empty_slowly(8, 2_000);
    assert!(runs.len() > 1, "{runs:?}");
    assert!(
        runs.iter().all(|run| run.elapsed_ms < CALLER_WAITS_MS),
        "{runs:?}"
    );
}

/// A Trash with `count` empty folders besides `CHILD` in `PARENT`, and their ids.
fn trash_of_empty_folders(count: usize) -> (LargeTrash, Vec<String>) {
    let mut trash = LargeTrash::with(0, 0);
    add_home(&trash.host, &mut trash.state);
    for local_id in ["l-only", "l-shared"] {
        move_home(&trash.host, &mut trash.state, local_id);
    }
    let ids = (0..count).map(|n| format!("20000000-0000-4000-8000-0000000003{n:02}"));
    let ids: Vec<String> = ids.collect();
    for id in &ids {
        let (host, state) = (&trash.host, &mut trash.state);
        upsert_synced_ctr(host, state, id, Some(TRASH), "Empty", None);
    }
    (trash, ids)
}

#[test]
fn all_folders_of_a_run_are_read_in_one_request() {
    let (mut trash, _) = trash_of_empty_folders(4);
    let reads = Cell::new(0);
    let count = |_: &NativeCallbackHost, _: &mut WasmEngineState, url: &str| {
        reads.set(reads.get() + usize::from(url.ends_with("/writer-projections/query")));
    };
    let (data, ops) = trash.run_with(&Value::Null, None, Some(&count));
    assert_eq!(data["deletedContainerIds"].as_array().unwrap().len(), 6);
    // The other one is for the Trash.
    assert_eq!(reads.get(), 2, "{ops:?}");
}

#[test]
fn a_folder_that_cannot_be_read_does_not_keep_the_others() {
    let (mut trash, ids) = trash_of_empty_folders(2);
    let (data, _) = trash.run_with(&Value::Null, Some(CHILD), None);
    assert_eq!(data["keptContainerIds"], json!([CHILD, PARENT]));
    let mut deleted = data["deletedContainerIds"].as_array().unwrap().clone();
    deleted.sort_by_key(Value::to_string);
    assert_eq!(deleted, ids);
}

/// A run that has no time left starts over after its last answer like any other, and
/// has to ask for the same folders then. Reading them all takes that time, and still
/// each run deletes one: the caller goes on until nothing is left.
#[test]
fn a_run_with_time_only_to_read_its_folders_still_deletes_one() {
    let (mut trash, ids) = trash_of_empty_folders(3);
    let wait = |host: &NativeCallbackHost, _: &mut WasmEngineState, _: &str| {
        host.advance_ms(16_000);
    };
    let mut continuation = Value::Null;
    for _ in 0..6 {
        let (data, _) = trash.run_with(&continuation, None, Some(&wait));
        assert_eq!(data["keptContainerIds"], json!([]), "{data}");
        assert_ne!(data["deletedContainerIds"], json!([]), "{data}");
        continuation = data["continuation"].clone();
        if continuation.is_null() {
            break;
        }
    }
    assert!(continuation.is_null() && !ids.iter().any(|id| trash.has_folder(id)));
}

#[test]
fn a_run_whose_clock_jumps_before_its_first_request_still_begins() {
    assert_eq!(purge_request_limit(0, u64::MAX), purge_request_limit(0, 0));
}

#[test]
fn a_run_gets_somewhere_however_slow_the_answers_are() {
    let runs = empty_slowly(3, 16_000);
    assert_eq!(runs[0].purged, 1, "{runs:?}");
}
