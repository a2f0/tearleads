//! Compact, deterministic `O(n log n)` stable sorting and incremental ordered
//! collection builders that avoid Rust stdlib's large per-call-site driftsort
//! and `BTreeMap::from_iter` monomorphizations in WASM bundles.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

/// Non-generic bottom-up stable merge sort returning the sorted index
/// permutation `[0..len]` (compiled once for the entire binary).
#[cfg(any(target_arch = "wasm32", test))]
#[inline(never)]
fn sort_indices_stable(len: usize, cmp: &mut dyn FnMut(usize, usize) -> Ordering) -> Vec<usize> {
    if len <= 1 {
        return (0..len).collect();
    }
    let mut src: Vec<usize> = (0..len).collect();
    let mut dst: Vec<usize> = vec![0; len];
    let mut width = 1_usize;
    while width < len {
        let mut left = 0_usize;
        while left < len {
            let mid = left.saturating_add(width).min(len);
            let right = mid.saturating_add(width).min(len);
            let mut i = left;
            let mut j = mid;
            let mut out = left;
            while i < mid && j < right {
                let (Some(&li), Some(&rj)) = (src.get(i), src.get(j)) else {
                    break;
                };
                if let Some(slot) = dst.get_mut(out) {
                    if cmp(li, rj) == Ordering::Greater {
                        *slot = rj;
                        j += 1;
                    } else {
                        *slot = li;
                        i += 1;
                    }
                }
                out += 1;
            }
            while i < mid {
                if let (Some(&li), Some(slot)) = (src.get(i), dst.get_mut(out)) {
                    *slot = li;
                }
                i += 1;
                out += 1;
            }
            while j < right {
                if let (Some(&rj), Some(slot)) = (src.get(j), dst.get_mut(out)) {
                    *slot = rj;
                }
                j += 1;
                out += 1;
            }
            left = right;
        }
        std::mem::swap(&mut src, &mut dst);
        width = width.saturating_mul(2);
    }
    src
}

/// Applies `perm` in-place via `swap` so element `i` receives the element
/// originally at `perm[i]`, consuming `perm` in `O(n)` swaps (compiled once).
#[inline(never)]
pub(crate) fn apply_permutation_swaps(
    len: usize,
    perm: &mut [usize],
    swap: &mut dyn FnMut(usize, usize),
) {
    let len = len.min(perm.len());
    for start in 0..len {
        let Some(&first) = perm.get(start) else {
            continue;
        };
        if first == start || first >= len {
            continue;
        }
        let mut cur = start;
        while let Some(&next) = perm.get(cur) {
            if let Some(slot) = perm.get_mut(cur) {
                *slot = cur;
            }
            if next == start || next >= len {
                break;
            }
            swap(cur, next);
            cur = next;
        }
    }
}

/// Sorts `slice` stably in `O(n log n)` worst-case time using `cmp`.
///
/// On `wasm32`, routes through a single non-generic index merge sort so Rust
/// does not monomorphize stdlib driftsort per closure type; on native targets,
/// delegates directly to `slice::sort_by` for zero-allocation speed.
pub fn sort_stable_by<T, F>(slice: &mut [T], cmp: F)
where
    F: FnMut(&T, &T) -> Ordering,
{
    if slice.len() <= 1 {
        return;
    }
    #[cfg(target_arch = "wasm32")]
    {
        let mut cmp = cmp;
        sort_stable_by_compact(slice, &mut cmp);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        slice.sort_by(cmp);
    }
}

#[cfg(any(target_arch = "wasm32", test))]
#[inline(never)]
fn sort_stable_by_compact<T>(slice: &mut [T], cmp: &mut dyn FnMut(&T, &T) -> Ordering) {
    if slice.len() <= 1 {
        return;
    }
    let mut perm = sort_indices_stable(
        slice.len(),
        &mut |i, j| match (slice.get(i), slice.get(j)) {
            (Some(a), Some(b)) => cmp(a, b),
            _ => Ordering::Equal,
        },
    );
    apply_permutation_swaps(slice.len(), &mut perm, &mut |a, b| slice.swap(a, b));
}

/// Sorts `slice` stably in ascending [`Ord`] order.
pub fn sort_stable<T: Ord>(slice: &mut [T]) {
    sort_stable_by(slice, Ord::cmp);
}

/// Sorts `slice` stably in ascending order by a key extracted via `key`.
pub fn sort_stable_by_key<T, K, F>(slice: &mut [T], mut key: F)
where
    K: Ord,
    F: FnMut(&T) -> K,
{
    sort_stable_by(slice, |a, b| key(a).cmp(&key(b)));
}

/// Builds a [`BTreeMap`] via incremental `insert` instead of `BTreeMap::from_iter`,
/// avoiding per-type bulk-sort monomorphization in WASM bundles.
#[must_use]
pub fn collect_btree_map<K: Ord, V>(iter: impl IntoIterator<Item = (K, V)>) -> BTreeMap<K, V> {
    let mut map = BTreeMap::new();
    for (k, v) in iter {
        map.insert(k, v);
    }
    map
}

/// Builds a [`BTreeSet`] via incremental `insert` instead of `BTreeSet::from_iter`.
#[must_use]
pub fn collect_btree_set<T: Ord>(iter: impl IntoIterator<Item = T>) -> BTreeSet<T> {
    let mut set = BTreeSet::new();
    for item in iter {
        set.insert(item);
    }
    set
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sort_stable_handles_edge_cases_and_preserves_order_of_equal_keys() {
        let mut empty: Vec<i32> = Vec::new();
        sort_stable(&mut empty);
        assert_eq!(empty, [] as [i32; 0]);

        let mut single = vec![42];
        sort_stable(&mut single);
        assert_eq!(single, vec![42]);

        let mut pairs = vec![
            (3, "a"),
            (1, "b"),
            (2, "c"),
            (1, "d"),
            (3, "e"),
            (2, "f"),
            (1, "g"),
            (0, "h"),
        ];
        sort_stable_by_key(&mut pairs, |p| p.0);
        assert_eq!(
            pairs,
            vec![
                (0, "h"),
                (1, "b"),
                (1, "d"),
                (1, "g"),
                (2, "c"),
                (2, "f"),
                (3, "a"),
                (3, "e"),
            ]
        );
    }

    #[test]
    fn sort_stable_matches_std_sort_across_permutations() {
        let mut input: Vec<u32> = (0..97).map(|i| (i * 37 + 13) % 29).collect();
        let mut expected = input.clone();
        expected.sort_unstable();
        let mut compact = input.clone();
        sort_stable(&mut input);
        sort_stable_by_compact(&mut compact, &mut Ord::cmp);
        assert_eq!(input, expected);
        assert_eq!(compact, expected);

        let mut stable_pairs = vec![(2, "a"), (1, "b"), (2, "c"), (1, "d")];
        sort_stable_by_compact(&mut stable_pairs, &mut |x, y| x.0.cmp(&y.0));
        assert_eq!(stable_pairs, vec![(1, "b"), (1, "d"), (2, "a"), (2, "c")]);
    }

    #[test]
    fn compact_helpers_match_the_standard_ones_on_equal_keys() {
        for len in [0, 1, 2, 3, 20, 33, 400_usize] {
            for kinds in [1, 3, 20, 400_usize] {
                let edges: Vec<(String, usize)> = (0..len)
                    .map(|i| (format!("folder-{}", (i * 37 + 13) % kinds), i))
                    .collect();
                let mut compact = edges.clone();
                sort_stable_by_compact(&mut compact, &mut |a, b| a.0.cmp(&b.0));
                let mut standard = edges.clone();
                standard.sort_by(|a, b| a.0.cmp(&b.0));
                assert_eq!(compact, standard);

                let ids: Vec<&str> = edges.iter().map(|(id, _)| id.as_str()).collect();
                let mut compact = ids.clone();
                sort_stable_by_compact(&mut compact, &mut Ord::cmp);
                let mut standard = ids.clone();
                standard.sort_unstable();
                assert_eq!(compact, standard);

                let standard: BTreeSet<&str> = ids.iter().copied().collect();
                assert_eq!(collect_btree_set(ids), standard);
                let standard: BTreeMap<String, usize> = edges.iter().cloned().collect();
                assert_eq!(collect_btree_map(edges), standard);
            }
        }
    }
}
