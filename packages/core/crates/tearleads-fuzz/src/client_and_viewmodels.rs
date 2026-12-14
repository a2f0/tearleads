//! Property and fuzz harnesses for FTS5 hybrid search/snippets, ISO date math,
//! fractional base-62 to-do order keys, `CatchUpCoordination` sync state
//! machine invariants, and `ViewModelSession` slice revision isolation.

use tearleads_client::persistence::search::{fold_search_text, parse_hybrid_search_query};
use tearleads_client::persistence::snippets::{
    build_document_search_snippet, build_windowed_search_segments, highlight_search_text,
};
use tearleads_client::sync::catchup::{CatchUpEvent, CatchUpState, transition_catch_up};
use tearleads_viewmodels::documents::iso_date::{
    add_days_iso, add_months_anchored_iso, diff_days_iso, end_of_week_iso, format_ymd_iso,
    parse_iso_ymd, start_of_week_iso, unix_days_to_ymd, weekday_utc, ymd_to_unix_days,
};
use tearleads_viewmodels::documents::todo::{is_valid_order_key, order_key_between};
use tearleads_viewmodels::slice::{SliceId, SliceObserver, SliceRevision};
use tearleads_viewmodels::store::ViewModelSession;

const BASE62_DIGITS: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

fn make_valid_order_key(seed_bytes: &[u8]) -> String {
    let mut out = String::new();
    for &b in seed_bytes.iter().take(6) {
        out.push(char::from(BASE62_DIGITS[usize::from(b) % 62]));
    }
    // Ensure non-empty and never ends in '0'.
    let tail = BASE62_DIGITS[1 + (usize::from(seed_bytes.first().copied().unwrap_or(0)) % 61)];
    out.push(char::from(tail));
    out
}

/// Verifies that an emitted FTS5 `MATCH` expression consists exclusively of
/// space-separated double-quoted phrase literals (`"..."`, with `""` escaping
/// internal quotes), optionally suffixed with `*` when `allow_prefix_star` is
/// `true`. Rejects unquoted operators (`OR`, `AND`, `NOT`, `NEAR`), stray
/// quotes, or bare wildcards.
fn is_safe_quoted_fts5_expr(expr: &str, allow_prefix_star: bool) -> bool {
    let bytes = expr.as_bytes();
    let mut i = 0;
    let mut token_count = 0_usize;
    while i < bytes.len() {
        if bytes[i] != b'"' {
            return false;
        }
        i += 1;
        let mut closed = false;
        while i < bytes.len() {
            if bytes[i] == b'"' {
                if bytes.get(i + 1) == Some(&b'"') {
                    i += 2;
                    continue;
                }
                i += 1;
                closed = true;
                break;
            }
            i += 1;
        }
        if !closed {
            return false;
        }
        if allow_prefix_star && bytes.get(i) == Some(&b'*') {
            i += 1;
        }
        token_count += 1;
        if i < bytes.len() {
            if bytes[i] != b' ' {
                return false;
            }
            i += 1;
            if i == bytes.len() {
                return false;
            }
        }
    }
    token_count > 0
}

pub(crate) fn check_fts5_hybrid_search_and_snippets(input: &(String, String, String, String)) {
    let (query, structured, attachment, body) = input;
    let parsed = parse_hybrid_search_query(query);
    assert!(
        parsed.terms.len() <= 16,
        "search terms must be capped at 16"
    );
    if let Some(word_expr) = &parsed.word_match_expr {
        assert!(
            is_safe_quoted_fts5_expr(word_expr, true),
            "FTS5 word MATCH expression contains unquoted/unsafe syntax: {word_expr}"
        );
    }
    if let Some(trigram_expr) = &parsed.trigram_match_expr {
        assert!(
            is_safe_quoted_fts5_expr(trigram_expr, false),
            "FTS5 trigram MATCH expression contains unquoted/unsafe syntax: {trigram_expr}"
        );
    }

    let folded = fold_search_text(query);
    assert_eq!(
        folded,
        fold_search_text(&folded),
        "fold_search_text must be idempotent"
    );

    // Highlight segments must reconstruct the original text losslessly.
    let segments = highlight_search_text(body, &parsed.highlight_terms);
    let reconstructed: String = segments.iter().map(|s| s.text.as_str()).collect();
    assert_eq!(reconstructed, *body);

    let _ = build_windowed_search_segments(body, &parsed.highlight_terms, false);
    let _ = build_windowed_search_segments(body, &parsed.highlight_terms, true);
    let _ = build_document_search_snippet(structured, attachment, body, &parsed.highlight_terms);
}

#[test]
fn fuzz_fts5_hybrid_search_and_snippets() {
    bolero::check!()
        .with_type::<(String, String, String, String)>()
        .for_each(check_fts5_hybrid_search_and_snippets);
}

#[test]
fn fuzz_iso_date_parsers_arbitrary_strings_never_panic() {
    // Explicit extreme i64 boundaries must never overflow or panic.
    for extreme in [
        i64::MIN,
        i64::MIN + 1,
        -1_000_000_000_000,
        1_000_000_000_000,
        i64::MAX - 1,
        i64::MAX,
    ] {
        let _ = unix_days_to_ymd(extreme);
        let _ = add_days_iso("2026-01-01", extreme);
        let _ = add_months_anchored_iso("2026-01-01", extreme);
    }

    // Arbitrary strings and extreme deltas must never panic.
    bolero::check!()
        .with_type::<(String, i64, u32)>()
        .for_each(|(raw_date, delta, week_start)| {
            let _ = parse_iso_ymd(raw_date);
            let _ = add_days_iso(raw_date, *delta);
            let _ = add_months_anchored_iso(raw_date, *delta);
            let _ = diff_days_iso(raw_date, raw_date);
            let _ = weekday_utc(raw_date);
            let _ = start_of_week_iso(raw_date, *week_start);
            let _ = end_of_week_iso(raw_date, *week_start);
            let _ = unix_days_to_ymd(*delta);
        });
}

#[test]
fn fuzz_iso_date_gregorian_reversible_arithmetic() {
    // Valid Gregorian dates satisfy exact reversible day arithmetic.
    bolero::check!().with_type::<(u16, u8, u8, i16)>().for_each(
        |(raw_year, raw_month, raw_day, raw_delta)| {
            let year = i32::from(1900 + (*raw_year % 200));
            let month = u32::from(1 + (*raw_month % 12));
            let day = u32::from(1 + (*raw_day % 28));
            let iso = format_ymd_iso(year, month, day);
            assert_eq!(parse_iso_ymd(&iso), Some((year, month, day)));

            let unix = ymd_to_unix_days(year, month, day);
            assert_eq!(unix_days_to_ymd(unix), (year, month, day));

            let delta = i64::from(*raw_delta % 10_000);
            let shifted = add_days_iso(&iso, delta);
            assert_eq!(diff_days_iso(&iso, &shifted), delta);
            assert_eq!(add_days_iso(&shifted, -delta), iso);
        },
    );
}

#[test]
fn fuzz_todo_order_keys_midpoint_density() {
    // Strictly ordered valid base-62 order keys always have a strictly between midpoint.
    bolero::check!()
        .with_type::<(Vec<u8>, Vec<u8>)>()
        .for_each(|(seed_a, seed_b)| {
            let k1 = make_valid_order_key(seed_a);
            let k2 = make_valid_order_key(seed_b);
            assert!(is_valid_order_key(&k1));
            assert!(is_valid_order_key(&k2));

            let (low, high) = match k1.cmp(&k2) {
                std::cmp::Ordering::Less => (k1, k2),
                std::cmp::Ordering::Greater => (k2, k1),
                std::cmp::Ordering::Equal => {
                    assert!(order_key_between(Some(&k1), Some(&k2)).is_err());
                    return;
                }
            };

            let mid = order_key_between(Some(&low), Some(&high))
                .expect("strictly ordered keys must always admit a midpoint");
            assert!(is_valid_order_key(&mid), "midpoint {mid} must be valid");
            assert!(
                low < mid && mid < high,
                "density violated: {low} < {mid} < {high}"
            );

            let after = order_key_between(Some(&high), None).expect("key_after must succeed");
            assert!(is_valid_order_key(&after));
            assert!(high < after);
        });
}

fn assert_not_vouched(state: &CatchUpState, cid: &str) {
    match state {
        CatchUpState::Idle => {}
        CatchUpState::AwaitingCrawl(p) | CatchUpState::AwaitingTurn(p) => {
            assert!(!p.listings.listed_since_container_ids.contains(cid));
        }
        CatchUpState::Overdue(l) => {
            assert!(!l.listed_since_container_ids.contains(cid));
        }
    }
}

fn apply_fuzzed_listed(
    state: &CatchUpState,
    wait_id: u64,
    ack_guess: u64,
    gen_guess: u64,
    cid: String,
) -> CatchUpState {
    let mut gens = tearleads_core::canonical::StringMap::new();
    if gen_guess > 0 {
        gens.insert(cid.clone(), gen_guess);
    }
    let expected_match = match state {
        CatchUpState::Idle => false,
        CatchUpState::AwaitingCrawl(p) | CatchUpState::AwaitingTurn(p) => {
            p.listings.wait_id == wait_id
                && p.listings.acknowledgements == ack_guess
                && p.listings
                    .pending_generations
                    .get(&cid)
                    .copied()
                    .unwrap_or(0)
                    == gen_guess
        }
        CatchUpState::Overdue(l) => {
            l.wait_id == wait_id
                && l.acknowledgements == ack_guess
                && l.pending_generations.get(&cid).copied().unwrap_or(0) == gen_guess
        }
    };
    let (next, changed) = transition_catch_up(
        state,
        &CatchUpEvent::Listed {
            wait_id,
            acknowledgements: ack_guess,
            container_ids: vec![cid],
            pending_generations: gens,
        },
    );
    if !expected_match {
        assert!(!changed, "mismatched Listed must never mutate state");
    }
    next
}

fn step_catch_up(
    state: &CatchUpState,
    op: u8,
    wait_id: u64,
    ack_guess: u64,
    gen_guess: u64,
    cid: String,
) -> CatchUpState {
    match op % 10 {
        0 => {
            let (next, changed) =
                transition_catch_up(state, &CatchUpEvent::Acknowledged { wait_id });
            assert!(changed);
            match &next {
                CatchUpState::AwaitingCrawl(p) => {
                    assert!(p.listings.listed_since_container_ids.is_empty());
                    assert!(p.listings.pending_generations.is_empty());
                }
                other => panic!("Acknowledged must enter AwaitingCrawl, got {other:?}"),
            }
            next
        }
        1 => transition_catch_up(state, &CatchUpEvent::CrawlSettled { wait_id }).0,
        2 => transition_catch_up(state, &CatchUpEvent::TurnOverdue { wait_id }).0,
        3 => transition_catch_up(state, &CatchUpEvent::Opened { container_id: cid }).0,
        4 => {
            transition_catch_up(
                state,
                &CatchUpEvent::AlreadyOwed {
                    wait_id,
                    container_ids: vec![cid],
                },
            )
            .0
        }
        5 => {
            let (cur_w, cur_ack, snap_gens) = match state {
                CatchUpState::Idle => (wait_id, 1, tearleads_core::canonical::StringMap::new()),
                CatchUpState::AwaitingCrawl(p) | CatchUpState::AwaitingTurn(p) => (
                    p.listings.wait_id,
                    p.listings.acknowledgements,
                    p.listings.pending_generations.clone(),
                ),
                CatchUpState::Overdue(l) => {
                    (l.wait_id, l.acknowledgements, l.pending_generations.clone())
                }
            };
            let (after_list, _) = transition_catch_up(
                state,
                &CatchUpEvent::Listed {
                    wait_id: cur_w,
                    acknowledgements: cur_ack,
                    container_ids: vec![cid.clone()],
                    pending_generations: snap_gens.clone(),
                },
            );
            let (after_pending, _) = transition_catch_up(
                &after_list,
                &CatchUpEvent::PendingDiscovery {
                    container_id: cid.clone(),
                },
            );
            // Core TLA+ safety invariant: a stale Listed captured before
            // PendingDiscovery must NEVER re-insert `cid` into listed_since.
            let (after_stale, stale_changed) = transition_catch_up(
                &after_pending,
                &CatchUpEvent::Listed {
                    wait_id: cur_w,
                    acknowledgements: cur_ack,
                    container_ids: vec![cid.clone()],
                    pending_generations: snap_gens,
                },
            );
            assert!(!stale_changed, "stale Listed must not mutate state");
            assert_not_vouched(&after_stale, &cid);
            after_stale
        }
        6 => {
            let (next, _) = transition_catch_up(
                state,
                &CatchUpEvent::PendingDiscovery {
                    container_id: cid.clone(),
                },
            );
            assert_not_vouched(&next, &cid);
            next
        }
        7 => transition_catch_up(state, &CatchUpEvent::TurnTaken { wait_id }).0,
        8 => apply_fuzzed_listed(state, wait_id, ack_guess, gen_guess, cid),
        _ => {
            let (next, _) = transition_catch_up(state, &CatchUpEvent::Stopped);
            assert_eq!(next, CatchUpState::Idle);
            next
        }
    }
}

pub(crate) fn check_catch_up_state_machine_tla_safety(steps: &[(u8, u8, u8, u8, u8)]) {
    let mut state = CatchUpState::Idle;
    let containers = ["c0", "c1", "c2", "c3"];

    for &(op, raw_wait, raw_ack, raw_gen, raw_container) in steps.iter().take(40) {
        let wait_id = u64::from(raw_wait % 4) + 1;
        let ack_guess = u64::from(raw_ack % 4) + 1;
        let gen_guess = u64::from(raw_gen % 4);
        let cid = containers[usize::from(raw_container) % containers.len()].to_owned();
        state = step_catch_up(&state, op, wait_id, ack_guess, gen_guess, cid);
    }
}

#[test]
fn fuzz_catch_up_state_machine_tla_safety_invariants() {
    bolero::check!()
        .with_type::<Vec<(u8, u8, u8, u8, u8)>>()
        .for_each(|steps| check_catch_up_state_machine_tla_safety(steps));
}

struct RecordingObserver(Vec<(SliceId, SliceRevision)>);

impl SliceObserver for RecordingObserver {
    fn on_slice_changed(&mut self, slice: SliceId, revision: SliceRevision) {
        self.0.push((slice, revision));
    }
}

#[test]
fn fuzz_viewmodel_session_slice_revision_isolation() {
    bolero::check!()
        .with_type::<Vec<Vec<u8>>>()
        .for_each(|batches| {
            let mut session = ViewModelSession::new(1, "fuzz-scope".to_owned());
            for batch in batches.iter().take(16) {
                let before: Vec<(SliceId, SliceRevision)> = SliceId::ALL
                    .iter()
                    .map(|&s| (s, session.revision(s)))
                    .collect();
                let slices: Vec<SliceId> = batch
                    .iter()
                    .take(12)
                    .map(|&b| SliceId::ALL[usize::from(b) % SliceId::ALL.len()])
                    .collect();
                let mut observer = RecordingObserver(Vec::new());
                let dirty = session.mark_dirty_and_notify(&slices, &mut observer);

                // Observer notifications match returned dirty revisions 1-to-1.
                assert_eq!(observer.0, dirty);

                for &(slice, prev_rev) in &before {
                    let next_rev = session.revision(slice);
                    if slices.contains(&slice) {
                        assert_eq!(
                            next_rev,
                            SliceRevision(prev_rev.0 + 1),
                            "touched slice must increment by exactly 1 even with duplicates"
                        );
                    } else {
                        assert_eq!(
                            next_rev, prev_rev,
                            "untouched slice must preserve its exact revision"
                        );
                    }
                }
            }
        });
}
