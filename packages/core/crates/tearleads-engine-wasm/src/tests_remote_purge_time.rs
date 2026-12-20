//! A run of a confirmed deletion is short, and ends by itself while its caller
//! still waits.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::Value;
use tearleads_engine::sync::mutations::purge_request_limit;

use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_purge_continuation::LargeTrash;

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

#[test]
fn a_run_whose_clock_jumps_before_its_first_request_still_begins() {
    assert_eq!(purge_request_limit(0, u64::MAX), purge_request_limit(0, 0));
}

#[test]
fn a_run_gets_somewhere_however_slow_the_answers_are() {
    let runs = empty_slowly(3, 16_000);
    assert_eq!(runs[0].purged, 1, "{runs:?}");
}
