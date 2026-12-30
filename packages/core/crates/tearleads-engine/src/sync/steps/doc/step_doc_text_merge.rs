//! Deterministic line-level three-way text merge used by
//! [`super::step_doc_seed_merge`] when reconciling diverged offline edits on an
//! adopted Continuity seeded document.

const MAX_LCS_CELLS: usize = 250_000;

fn split_lines(s: &str) -> Vec<&str> {
    if s.is_empty() {
        Vec::new()
    } else {
        s.split('\n').collect()
    }
}

/// Returns `(line, index)` sorted by `line` containing ONLY lines that appear
/// exactly once in `lines`. Uses a sorted `Vec` instead of `BTreeMap` to avoid
/// a WASM `BTreeMap` monomorphization while keeping O(N log N) complexity.
fn sorted_unique_lines<'a>(lines: &[&'a str]) -> Vec<(&'a str, usize)> {
    let mut pairs: Vec<(&'a str, usize)> = lines
        .iter()
        .enumerate()
        .map(|(idx, &line)| (line, idx))
        .collect();
    tearleads_core::canonical::sort_stable_by(&mut pairs, |a, b| a.0.cmp(b.0));
    let mut unique = Vec::with_capacity(pairs.len());
    let mut i = 0;
    while i < pairs.len() {
        let Some(&(line, idx)) = pairs.get(i) else {
            break;
        };
        let mut j = i + 1;
        while pairs.get(j).is_some_and(|&(other, _)| other == line) {
            j += 1;
        }
        if j == i + 1 {
            unique.push((line, idx));
        }
        i = j;
    }
    unique
}

/// Linear-space O(N log N) patience-style anchor fallback for oversized notes:
/// finds lines appearing exactly once in both `left` and `right`, then takes
/// their longest strictly increasing subsequence in `right`.
fn unique_line_anchors(left: &[&str], right: &[&str]) -> Vec<(usize, usize)> {
    let left_uniq = sorted_unique_lines(left);
    let right_uniq = sorted_unique_lines(right);
    let mut candidates = Vec::new();
    for (li, &line) in left.iter().enumerate() {
        if left_uniq.binary_search_by_key(&line, |&(l, _)| l).is_ok()
            && let Ok(pos) = right_uniq.binary_search_by_key(&line, |&(r, _)| r)
            && let Some(&(_, r_idx)) = right_uniq.get(pos)
        {
            candidates.push((li, r_idx));
        }
    }
    if candidates.is_empty() {
        return candidates;
    }
    let mut tails: Vec<usize> = Vec::new();
    let mut prev: Vec<Option<usize>> = vec![None; candidates.len()];
    for idx in 0..candidates.len() {
        let Some(&(_, r_val)) = candidates.get(idx) else {
            continue;
        };
        let pos = tails.partition_point(|&tail_idx| {
            candidates.get(tail_idx).is_some_and(|&(_, tv)| tv < r_val)
        });
        if pos > 0
            && let Some(&pred) = tails.get(pos - 1)
            && let Some(slot) = prev.get_mut(idx)
        {
            *slot = Some(pred);
        }
        if let Some(slot) = tails.get_mut(pos) {
            *slot = idx;
        } else {
            tails.push(idx);
        }
    }
    let mut out = Vec::with_capacity(tails.len());
    let mut cur = tails.last().copied();
    while let Some(idx) = cur {
        if let Some(&pair) = candidates.get(idx) {
            out.push(pair);
        }
        cur = prev.get(idx).copied().flatten();
    }
    out.reverse();
    out
}

/// Computes monotone anchor pairs `(left_idx, right_idx)` where
/// `left[left_idx] == right[right_idx]`, using exact DP LCS within
/// `MAX_LCS_CELLS` and O(N log N) unique-line anchors above it.
fn line_anchors(left: &[&str], right: &[&str]) -> Vec<(usize, usize)> {
    let (rows, cols_inner) = (left.len(), right.len());
    if rows.saturating_mul(cols_inner) > MAX_LCS_CELLS {
        return unique_line_anchors(left, right);
    }
    let stride = cols_inner + 1;
    let mut table = vec![0_u32; (rows + 1) * stride];
    for row in (0..rows).rev() {
        let Some(&left_line) = left.get(row) else {
            continue;
        };
        for col in (0..cols_inner).rev() {
            let val = if right.get(col).copied() == Some(left_line) {
                table
                    .get((row + 1) * stride + (col + 1))
                    .copied()
                    .unwrap_or(0)
                    + 1
            } else {
                let down = table.get((row + 1) * stride + col).copied().unwrap_or(0);
                let across = table.get(row * stride + (col + 1)).copied().unwrap_or(0);
                down.max(across)
            };
            if let Some(cell) = table.get_mut(row * stride + col) {
                *cell = val;
            }
        }
    }
    let mut pairs = Vec::new();
    let (mut row, mut col) = (0, 0);
    while row < rows && col < cols_inner {
        if left.get(row) == right.get(col) {
            pairs.push((row, col));
            row += 1;
            col += 1;
        } else {
            let down = table.get((row + 1) * stride + col).copied().unwrap_or(0);
            let across = table.get(row * stride + (col + 1)).copied().unwrap_or(0);
            if down >= across {
                row += 1;
            } else {
                col += 1;
            }
        }
    }
    pairs
}

/// Merges a conflicting `(remote_chunk, local_chunk)` region by stripping
/// matching prefix and suffix lines so overlapping insertions (e.g. `X` vs
/// `X\nY`) are emitted once rather than duplicated.
fn emit_conflict_deduped<'a>(
    remote_chunk: &[&'a str],
    local_chunk: &[&'a str],
    out: &mut Vec<&'a str>,
) {
    let min_len = remote_chunk.len().min(local_chunk.len());
    let mut pre = 0;
    while pre < min_len && remote_chunk.get(pre) == local_chunk.get(pre) {
        pre += 1;
    }
    let mut suf = 0;
    while pre + suf < min_len
        && remote_chunk.get(remote_chunk.len() - 1 - suf)
            == local_chunk.get(local_chunk.len() - 1 - suf)
    {
        suf += 1;
    }
    out.extend_from_slice(remote_chunk.get(..pre).unwrap_or(&[]));
    out.extend_from_slice(
        remote_chunk
            .get(pre..remote_chunk.len() - suf)
            .unwrap_or(&[]),
    );
    out.extend_from_slice(local_chunk.get(pre..local_chunk.len() - suf).unwrap_or(&[]));
    out.extend_from_slice(remote_chunk.get(remote_chunk.len() - suf..).unwrap_or(&[]));
}

fn unchanged_span(
    anchors: &[Option<usize>],
    start_base: usize,
    end_base: usize,
    start_side: usize,
) -> bool {
    (start_base..end_base)
        .all(|k| anchors.get(k).copied().flatten() == Some(start_side + (k - start_base)))
}

fn next_anchor_from(anchors: &[Option<usize>], start: usize, side_len: usize) -> (usize, usize) {
    for idx in start..anchors.len() {
        if let Some(side_idx) = anchors.get(idx).copied().flatten() {
            return (idx, side_idx);
        }
    }
    (anchors.len(), side_len)
}

fn next_common_anchor(
    remote_by_base: &[Option<usize>],
    local_by_base: &[Option<usize>],
    start: usize,
    remote_len: usize,
    local_len: usize,
) -> (usize, usize, usize) {
    for idx in start..remote_by_base.len() {
        if let (Some(ri), Some(li)) = (
            remote_by_base.get(idx).copied().flatten(),
            local_by_base.get(idx).copied().flatten(),
        ) {
            return (idx, ri, li);
        }
    }
    (remote_by_base.len(), remote_len, local_len)
}

fn build_anchor_map(base: &[&str], side: &[&str]) -> Vec<Option<usize>> {
    let mut map = vec![None; base.len()];
    for (base_idx, side_idx) in line_anchors(base, side) {
        if let Some(slot) = map.get_mut(base_idx) {
            *slot = Some(side_idx);
        }
    }
    map
}

fn try_emit_prefix<'a>(
    (side_mid, side_at, side_idx): (&[&'a str], Option<usize>, &mut usize),
    (other_mid, other_at, other_idx, other_by_base): (
        &[&'a str],
        Option<usize>,
        &mut usize,
        &[Option<usize>],
    ),
    bi: usize,
    out: &mut Vec<&'a str>,
) -> bool {
    if !(other_at == Some(*other_idx) || other_at.is_none()) {
        return false;
    }
    let Some(next) = side_at.filter(|&v| v > *side_idx) else {
        return false;
    };
    let inserted = side_mid.get(*side_idx..next).unwrap_or(&[]);
    out.extend_from_slice(inserted);
    if other_at.is_none() {
        let (_, other_end) = next_anchor_from(other_by_base, bi, other_mid.len());
        if other_mid
            .get(*other_idx..other_end)
            .is_some_and(|rest| rest.starts_with(inserted))
        {
            *other_idx += inserted.len();
        }
    }
    *side_idx = next;
    true
}

fn merge_mid_lines<'a>(
    base_mid: &[&'a str],
    remote_mid: &[&'a str],
    local_mid: &[&'a str],
    out: &mut Vec<&'a str>,
) {
    let remote_by_base = build_anchor_map(base_mid, remote_mid);
    let local_by_base = build_anchor_map(base_mid, local_mid);
    let (mut bi, mut ri, mut li) = (0, 0, 0);
    while bi < base_mid.len() {
        let r_at = remote_by_base.get(bi).copied().flatten();
        let l_at = local_by_base.get(bi).copied().flatten();
        if r_at == Some(ri) && l_at == Some(li) {
            if let Some(&line) = base_mid.get(bi) {
                out.push(line);
            }
            (bi, ri, li) = (bi + 1, ri + 1, li + 1);
            continue;
        }
        if try_emit_prefix(
            (remote_mid, r_at, &mut ri),
            (local_mid, l_at, &mut li, &local_by_base),
            bi,
            out,
        ) || try_emit_prefix(
            (local_mid, l_at, &mut li),
            (remote_mid, r_at, &mut ri, &remote_by_base),
            bi,
            out,
        ) {
            continue;
        }
        let (br, r_end) = next_anchor_from(&remote_by_base, bi, remote_mid.len());
        if br > bi && unchanged_span(&local_by_base, bi, br, li) {
            out.extend_from_slice(remote_mid.get(ri..r_end).unwrap_or(&[]));
            (bi, ri, li) = (br, r_end, li + (br - bi));
            continue;
        }
        let (bl, l_end) = next_anchor_from(&local_by_base, bi, local_mid.len());
        if bl > bi && unchanged_span(&remote_by_base, bi, bl, ri) {
            out.extend_from_slice(local_mid.get(li..l_end).unwrap_or(&[]));
            (bi, ri, li) = (bl, ri + (bl - bi), l_end);
            continue;
        }
        let (b_next, r_next, l_next) = next_common_anchor(
            &remote_by_base,
            &local_by_base,
            bi,
            remote_mid.len(),
            local_mid.len(),
        );
        let b_chunk = base_mid.get(bi..b_next).unwrap_or(&[]);
        let r_chunk = remote_mid.get(ri..r_next).unwrap_or(&[]);
        let l_chunk = local_mid.get(li..l_next).unwrap_or(&[]);
        if r_chunk == l_chunk || l_chunk == b_chunk {
            out.extend_from_slice(r_chunk);
        } else if r_chunk == b_chunk {
            out.extend_from_slice(l_chunk);
        } else if !b_chunk.is_empty()
            && b_chunk.len() < base_mid.len()
            && b_chunk.len().saturating_mul(r_chunk.len()) <= MAX_LCS_CELLS
            && b_chunk.len().saturating_mul(l_chunk.len()) <= MAX_LCS_CELLS
        {
            merge_mid_lines(b_chunk, r_chunk, l_chunk, out);
        } else {
            emit_conflict_deduped(r_chunk, l_chunk, out);
        }
        (bi, ri, li) = (b_next, r_next, l_next);
    }
    let (r_tail, l_tail) = (
        remote_mid.get(ri..).unwrap_or(&[]),
        local_mid.get(li..).unwrap_or(&[]),
    );
    if r_tail == l_tail || l_tail.is_empty() {
        out.extend_from_slice(r_tail);
    } else if r_tail.is_empty() {
        out.extend_from_slice(l_tail);
    } else {
        emit_conflict_deduped(r_tail, l_tail, out);
    }
}

/// Deterministic three-way line merge of `(base, remote, local)` preserving
/// non-overlapping edits (including adjacent lines and deletes), deduplicating
/// overlapping shared insertions, and scaling linearly above `MAX_LCS_CELLS`.
pub(super) fn merge_three_way_text(base: &str, remote: &str, local: &str) -> String {
    if local == base {
        return remote.to_owned();
    }
    if remote == base {
        return local.to_owned();
    }
    if remote == local {
        return remote.to_owned();
    }
    let (base_all, remote_all, local_all) =
        (split_lines(base), split_lines(remote), split_lines(local));
    let min_len = base_all.len().min(remote_all.len()).min(local_all.len());
    let mut pre = 0;
    while pre < min_len
        && base_all.get(pre) == remote_all.get(pre)
        && base_all.get(pre) == local_all.get(pre)
    {
        pre += 1;
    }
    let mut suf = 0;
    while pre + suf < min_len
        && base_all.get(base_all.len() - 1 - suf) == remote_all.get(remote_all.len() - 1 - suf)
        && base_all.get(base_all.len() - 1 - suf) == local_all.get(local_all.len() - 1 - suf)
    {
        suf += 1;
    }
    let base_mid = base_all.get(pre..base_all.len() - suf).unwrap_or(&[]);
    let remote_mid = remote_all.get(pre..remote_all.len() - suf).unwrap_or(&[]);
    let local_mid = local_all.get(pre..local_all.len() - suf).unwrap_or(&[]);

    let mut out: Vec<&str> = Vec::with_capacity(remote_all.len() + local_all.len());
    out.extend_from_slice(base_all.get(..pre).unwrap_or(&[]));
    merge_mid_lines(base_mid, remote_mid, local_mid, &mut out);
    out.extend_from_slice(base_all.get(base_all.len() - suf..).unwrap_or(&[]));
    out.join("\n")
}
