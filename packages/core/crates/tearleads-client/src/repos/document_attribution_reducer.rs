//! Pure Sans-I/O earliest-accepted-span reducer for local verified document
//! attribution (`document_verified_attribution`).
//!
//! Verified spans (`direct`) are immutable once accepted: later updates that
//! overlap already-covered counters only receive credit for uncovered counter
//! gaps. Provisional unsynced own-peer spans (`local_uncommitted`) fill only
//! gaps not covered by any verified span and are automatically trimmed, split,
//! or upgraded in place when verified spans arrive during push-ack or pull.

use tearleads_core::canonical::{StringMap, StringSet};

pub use super::document_attribution_types::{
    AttributionAuthorityKind, AttributionReductionPlan, IncomingAttributionSpan,
    IncomingAttributionUpdate, LocalUncommittedAuthor, TransparencyProofCoords,
    VerifiedAttributionSpan, VerifiedPeerAuthor, compare_peer_id_numeric, sort_attribution_spans,
};

fn uncovered_intervals(covered: &[(i32, i32)], span: (i32, i32)) -> Vec<(i32, i32)> {
    let mut gaps = Vec::new();
    let mut cursor = span.0;
    for &(held_start, held_end) in covered {
        if cursor >= span.1 || held_start >= span.1 {
            break;
        }
        if held_end <= cursor {
            continue;
        }
        if held_start > cursor {
            gaps.push((cursor, held_start));
        }
        cursor = held_end;
    }
    if cursor < span.1 {
        gaps.push((cursor, span.1));
    }
    gaps
}

fn merge_interval(covered: &[(i32, i32)], span: (i32, i32)) -> Vec<(i32, i32)> {
    let mut ordered = Vec::with_capacity(covered.len().saturating_add(1));
    ordered.extend_from_slice(covered);
    ordered.push(span);
    merge_sorted_intervals(ordered)
}

fn merge_sorted_intervals(mut intervals: Vec<(i32, i32)>) -> Vec<(i32, i32)> {
    tearleads_core::canonical::sort_stable_by_key(&mut intervals, |&(start, _)| start);
    let mut merged: Vec<(i32, i32)> = Vec::with_capacity(intervals.len());
    for next in intervals {
        if next.0 >= next.1 {
            continue;
        }
        if let Some(last) = merged.last_mut()
            && next.0 <= last.1
        {
            last.1 = last.1.max(next.1);
        } else {
            merged.push(next);
        }
    }
    merged
}

/// Subtracts `[cut_start, cut_end)` from `uncommitted`, returning `true` if any
/// row was removed, trimmed, or split.
fn subtract_from_uncommitted(
    uncommitted: &mut Vec<VerifiedAttributionSpan>,
    cut: (i32, i32),
) -> bool {
    let mut changed = false;
    let mut next = Vec::with_capacity(uncommitted.len());
    for row in uncommitted.drain(..) {
        if row.end_counter <= cut.0 || row.start_counter >= cut.1 {
            next.push(row);
            continue;
        }
        changed = true;
        if row.start_counter < cut.0 {
            let mut left = row.clone();
            left.end_counter = cut.0;
            next.push(left);
        }
        if cut.1 < row.end_counter {
            let mut right = row;
            right.start_counter = cut.1;
            next.push(right);
        }
    }
    *uncommitted = next;
    changed
}

fn coalesce_uncommitted_for_peer(rows: &mut Vec<VerifiedAttributionSpan>) {
    tearleads_core::canonical::sort_stable_by_key(rows, |row| row.start_counter);
    let mut merged: Vec<VerifiedAttributionSpan> = Vec::with_capacity(rows.len());
    for row in rows.drain(..) {
        if let Some(last) = merged.last_mut()
            && last.end_counter == row.start_counter
            && last.update_id == row.update_id
            && last.writer_user_id == row.writer_user_id
            && last.writer_device_id == row.writer_device_id
            && last.writer_key_fingerprint == row.writer_key_fingerprint
            && last.authority_kind == row.authority_kind
        {
            last.end_counter = row.end_counter;
        } else {
            merged.push(row);
        }
    }
    *rows = merged;
}

fn build_span_row(
    update: &IncomingAttributionUpdate,
    span: &IncomingAttributionSpan,
    start_counter: i32,
    end_counter: i32,
    receive_order: i64,
) -> VerifiedAttributionSpan {
    let (author_user_id, author_device_id, author_key_fingerprint, authority_kind) =
        if update.authority_kind.is_verified()
            && let Some(ref pa) = span.peer_author
            && pa.authority_kind.is_verified()
        {
            (
                pa.author_user_id.clone(),
                pa.author_device_id.clone(),
                pa.author_key_fingerprint.clone(),
                pa.authority_kind,
            )
        } else {
            (
                String::new(),
                String::new(),
                String::new(),
                update.authority_kind,
            )
        };
    VerifiedAttributionSpan {
        peer_id: span.peer_id.clone(),
        start_counter,
        end_counter,
        update_id: update.update_id.clone(),
        receive_order,
        writer_user_id: update.writer_user_id.clone(),
        writer_device_id: update.writer_device_id.clone(),
        writer_key_fingerprint: update.writer_key_fingerprint.clone(),
        author_user_id,
        author_device_id,
        author_key_fingerprint,
        authority_kind,
        signed_at: update.signed_at.clone(),
        server_created_at: update.server_created_at.clone(),
        transparency: update.transparency.clone(),
    }
}

/// Computes the deterministic delta needed to merge `incoming` updates (in
/// acceptance order) into `existing` attribution rows under the
/// earliest-accepted-span invariant.
///
/// Guarantees:
/// - Verified (`Direct`) rows in `existing` are never deleted or modified.
/// - Later updates overlapping earlier verified spans only receive credit for
///   uncovered counter gaps.
/// - `LocalUncommitted` rows are automatically trimmed, split, or replaced
///   when verified spans cover their counters.
/// - Re-applying an already-covered update batch yields an empty plan.
#[must_use]
pub fn reduce_verified_attribution_spans(
    existing: &[VerifiedAttributionSpan],
    incoming: &[IncomingAttributionUpdate],
) -> AttributionReductionPlan {
    reduce_verified_attribution_spans_with_baseline(existing, &[], incoming)
}

fn build_initial_reduction_state(
    existing: &[VerifiedAttributionSpan],
    pre_covered_spans: &[IncomingAttributionSpan],
) -> (ReductionState, StringMap<Vec<i32>>) {
    let next_receive_order = existing
        .iter()
        .filter(|row| row.authority_kind.is_verified())
        .map(|row| row.receive_order)
        .max()
        .unwrap_or(0);

    let mut verified_raw: StringMap<Vec<(i32, i32)>> = StringMap::new();
    let mut original_uncommitted_keys: StringMap<Vec<i32>> = StringMap::new();
    let mut uncommitted_by_peer: StringMap<Vec<VerifiedAttributionSpan>> = StringMap::new();
    let mut blank_timestamp_by_update_id: StringMap<Vec<(String, i32)>> = StringMap::new();
    let mut transparency_by_update_id: StringMap<Vec<(String, i32, TransparencyProofCoords)>> =
        StringMap::new();

    for span in pre_covered_spans {
        if span.start_counter < 0
            || span.start_counter >= span.end_counter
            || span.peer_id.is_empty()
        {
            continue;
        }
        push_map_vec(
            &mut verified_raw,
            &span.peer_id,
            (span.start_counter, span.end_counter),
        );
    }

    for row in existing {
        if row.start_counter < 0 || row.start_counter >= row.end_counter || row.peer_id.is_empty() {
            continue;
        }
        if row.authority_kind.is_verified() {
            push_map_vec(
                &mut verified_raw,
                &row.peer_id,
                (row.start_counter, row.end_counter),
            );
            if row.server_created_at.is_empty() && !row.update_id.is_empty() {
                push_map_vec(
                    &mut blank_timestamp_by_update_id,
                    &row.update_id,
                    (row.peer_id.clone(), row.start_counter),
                );
            }
            if !row.update_id.is_empty() {
                push_map_vec(
                    &mut transparency_by_update_id,
                    &row.update_id,
                    (
                        row.peer_id.clone(),
                        row.start_counter,
                        row.transparency.clone(),
                    ),
                );
            }
        } else {
            push_map_vec(
                &mut original_uncommitted_keys,
                &row.peer_id,
                row.start_counter,
            );
            push_map_vec(&mut uncommitted_by_peer, &row.peer_id, row.clone());
        }
    }

    let mut verified_covered: StringMap<Vec<(i32, i32)>> = StringMap::new();
    for (peer, intervals) in verified_raw {
        let _ = verified_covered.insert(peer, merge_sorted_intervals(intervals));
    }

    let state = ReductionState {
        next_receive_order,
        verified_covered,
        uncommitted_by_peer,
        blank_timestamp_by_update_id,
        transparency_by_update_id,
        touched_uncommitted_peers: StringSet::new(),
        new_verified_rows: Vec::new(),
        backfill_server_created_at: Vec::new(),
        backfill_transparency: Vec::new(),
    };
    (state, original_uncommitted_keys)
}

/// Computes the deterministic delta needed to merge `incoming` updates into
/// `existing` attribution rows while treating `pre_covered_spans` (such as
/// `documents.committed_version` on `local_uncommitted` paths) as already
/// covered so committed counters are not misclassified as uncommitted.
#[must_use]
pub fn reduce_verified_attribution_spans_with_baseline(
    existing: &[VerifiedAttributionSpan],
    pre_covered_spans: &[IncomingAttributionSpan],
    incoming: &[IncomingAttributionUpdate],
) -> AttributionReductionPlan {
    if incoming.is_empty() {
        return AttributionReductionPlan::default();
    }

    let (mut state, original_uncommitted_keys) =
        build_initial_reduction_state(existing, pre_covered_spans);

    for update in incoming {
        if update.authority_kind.is_verified() {
            apply_verified_update(&mut state, update);
        } else {
            apply_uncommitted_update(&mut state, update);
        }
    }

    finalize_reduction_plan(state, &original_uncommitted_keys)
}

fn finalize_reduction_plan(
    mut state: ReductionState,
    original_uncommitted_keys: &StringMap<Vec<i32>>,
) -> AttributionReductionPlan {
    let mut delete_keys: Vec<(String, i32)> = Vec::new();
    let mut insert_rows: Vec<VerifiedAttributionSpan> = state.new_verified_rows;
    let mut backfill_server_created_at = state.backfill_server_created_at;
    let mut backfill_transparency = state.backfill_transparency;

    for peer_id in state.touched_uncommitted_peers {
        if let Some(orig_starts) = original_uncommitted_keys.get(&peer_id) {
            for &start in orig_starts {
                delete_keys.push((peer_id.clone(), start));
            }
        }
        if let Some(mut rows) = state.uncommitted_by_peer.remove(&peer_id) {
            coalesce_uncommitted_for_peer(&mut rows);
            insert_rows.extend(rows);
        }
    }

    tearleads_core::canonical::sort_stable_by(&mut delete_keys, |left, right| {
        compare_peer_id_numeric(&left.0, &right.0).then_with(|| left.1.cmp(&right.1))
    });
    tearleads_core::canonical::sort_stable_by(&mut backfill_server_created_at, |left, right| {
        compare_peer_id_numeric(&left.0, &right.0).then_with(|| left.1.cmp(&right.1))
    });
    tearleads_core::canonical::sort_stable_by(&mut backfill_transparency, |left, right| {
        compare_peer_id_numeric(&left.0, &right.0).then_with(|| left.1.cmp(&right.1))
    });
    sort_attribution_spans(&mut insert_rows);

    AttributionReductionPlan {
        delete_keys,
        insert_rows,
        backfill_server_created_at,
        backfill_transparency,
    }
}

struct ReductionState {
    next_receive_order: i64,
    verified_covered: StringMap<Vec<(i32, i32)>>,
    uncommitted_by_peer: StringMap<Vec<VerifiedAttributionSpan>>,
    blank_timestamp_by_update_id: StringMap<Vec<(String, i32)>>,
    transparency_by_update_id: StringMap<Vec<(String, i32, TransparencyProofCoords)>>,
    touched_uncommitted_peers: StringSet,
    new_verified_rows: Vec<VerifiedAttributionSpan>,
    backfill_server_created_at: Vec<(String, i32, String)>,
    backfill_transparency: Vec<(String, i32, TransparencyProofCoords)>,
}

fn apply_verified_update(state: &mut ReductionState, update: &IncomingAttributionUpdate) {
    if !update.server_created_at.is_empty()
        && !update.update_id.is_empty()
        && let Some(keys) = state.blank_timestamp_by_update_id.remove(&update.update_id)
    {
        for (peer_id, start_counter) in keys {
            state.backfill_server_created_at.push((
                peer_id,
                start_counter,
                update.server_created_at.clone(),
            ));
        }
    }
    if update.transparency.is_complete()
        && !update.update_id.is_empty()
        && let Some(entries) = state.transparency_by_update_id.remove(&update.update_id)
    {
        for (peer_id, start_counter, existing_coords) in entries {
            let should_upgrade = !existing_coords.is_complete()
                || (existing_coords.log_id == update.transparency.log_id
                    && existing_coords.leaf_index < update.transparency.leaf_index);
            if should_upgrade {
                state.backfill_transparency.push((
                    peer_id,
                    start_counter,
                    update.transparency.clone(),
                ));
            }
        }
    }
    let mut assigned_order: Option<i64> = None;
    for span in &update.spans {
        if span.peer_id.is_empty()
            || span.start_counter < 0
            || span.start_counter >= span.end_counter
        {
            continue;
        }
        let claim = (span.start_counter, span.end_counter);
        let covered = state
            .verified_covered
            .get(&span.peer_id)
            .map_or(&[][..], Vec::as_slice);
        let gaps = uncovered_intervals(covered, claim);
        if gaps.is_empty() {
            continue;
        }
        let order = *assigned_order.get_or_insert_with(|| {
            state.next_receive_order = state.next_receive_order.saturating_add(1);
            state.next_receive_order
        });
        for (gap_start, gap_end) in gaps {
            state
                .new_verified_rows
                .push(build_span_row(update, span, gap_start, gap_end, order));
            if let Some(uncommitted) = state.uncommitted_by_peer.get_mut(&span.peer_id)
                && subtract_from_uncommitted(uncommitted, (gap_start, gap_end))
            {
                state.touched_uncommitted_peers.insert(span.peer_id.clone());
            }
        }
        let merged = merge_interval(covered, claim);
        let _ = state.verified_covered.insert(span.peer_id.clone(), merged);
    }
}

fn apply_uncommitted_update(state: &mut ReductionState, update: &IncomingAttributionUpdate) {
    for span in &update.spans {
        if span.peer_id.is_empty()
            || span.start_counter < 0
            || span.start_counter >= span.end_counter
        {
            continue;
        }
        let claim = (span.start_counter, span.end_counter);
        let mut all_intervals: Vec<(i32, i32)> = state
            .verified_covered
            .get(&span.peer_id)
            .cloned()
            .unwrap_or_default();
        if let Some(uncommitted) = state.uncommitted_by_peer.get(&span.peer_id) {
            all_intervals.extend(
                uncommitted
                    .iter()
                    .map(|row| (row.start_counter, row.end_counter)),
            );
        }
        let covered = merge_sorted_intervals(all_intervals);
        let gaps = uncovered_intervals(&covered, claim);
        if gaps.is_empty() {
            continue;
        }
        for (gap_start, gap_end) in gaps {
            push_map_vec(
                &mut state.uncommitted_by_peer,
                &span.peer_id,
                build_span_row(update, span, gap_start, gap_end, 0),
            );
        }
        state.touched_uncommitted_peers.insert(span.peer_id.clone());
    }
}

fn push_map_vec<T>(map: &mut StringMap<Vec<T>>, key: &str, value: T) {
    if let Some(items) = map.get_mut(key) {
        items.push(value);
    } else {
        let _ = map.insert(key.to_owned(), vec![value]);
    }
}

/// Applies `plan` to `existing` purely in memory and returns the resulting
/// canonically sorted attribution ledger.
#[must_use]
pub fn apply_reduction_plan_in_memory(
    existing: &[VerifiedAttributionSpan],
    plan: &AttributionReductionPlan,
) -> Vec<VerifiedAttributionSpan> {
    let mut out: Vec<VerifiedAttributionSpan> = existing
        .iter()
        .filter(|row| {
            !plan
                .delete_keys
                .iter()
                .any(|(peer, start)| peer == &row.peer_id && *start == row.start_counter)
        })
        .cloned()
        .map(|mut row| {
            if let Some((_, _, ts)) = plan
                .backfill_server_created_at
                .iter()
                .find(|(peer, start, _)| peer == &row.peer_id && *start == row.start_counter)
            {
                ts.clone_into(&mut row.server_created_at);
            }
            if let Some((_, _, coords)) = plan
                .backfill_transparency
                .iter()
                .find(|(peer, start, _)| peer == &row.peer_id && *start == row.start_counter)
            {
                row.transparency = coords.clone();
            }
            row
        })
        .collect();
    out.extend(plan.insert_rows.iter().cloned());
    sort_attribution_spans(&mut out);
    out
}

#[cfg(test)]
#[path = "document_attribution_reducer_tests.rs"]
mod tests;
