//! Compact deterministic string-keyed ordered map backed by a single shared
//! `BTreeMap<String, usize>` index and a `Vec<Option<V>>` value slab.
//!
//! Preserves `O(log n)` lookup/insert/remove and exact ascending key iteration
//! order while eliminating per-value-type `alloc::collections::btree`
//! monomorphization bloat in WASM bundles.

use std::collections::BTreeMap;
use std::fmt;

#[derive(Default)]
struct StringIndex {
    index: BTreeMap<String, usize>,
    free: Vec<usize>,
}

impl Clone for StringIndex {
    #[inline(never)]
    fn clone(&self) -> Self {
        Self {
            index: self.index.clone(),
            free: self.free.clone(),
        }
    }
}

impl StringIndex {
    #[inline(never)]
    fn lookup(&self, key: &str) -> Option<usize> {
        self.index.get(key).copied()
    }

    #[inline(never)]
    fn contains(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }

    #[inline(never)]
    fn insert_slot(&mut self, key: String, next_len: usize) -> usize {
        if let Some(&slot) = self.index.get(&key) {
            return slot;
        }
        if let Some(reused) = self.free.pop() {
            debug_assert!(reused < next_len, "free slot index must be < values.len()");
            if reused < next_len {
                let _ = self.index.insert(key, reused);
                return reused;
            }
            self.free.push(reused);
        }
        let _ = self.index.insert(key, next_len);
        next_len
    }

    #[inline(never)]
    fn remove_slot(&mut self, key: &str) -> Option<usize> {
        let slot = self.index.remove(key)?;
        self.free.push(slot);
        Some(slot)
    }

    #[inline(never)]
    fn pop_first_slot(&mut self) -> Option<(String, usize)> {
        let (key, slot) = self.index.pop_first()?;
        self.free.push(slot);
        Some((key, slot))
    }

    #[inline(never)]
    fn retain_slots(&mut self, keep: &mut dyn FnMut(&str, usize) -> bool) -> Vec<usize> {
        let mut to_remove = Vec::new();
        for (key, &slot) in &self.index {
            if !keep(key.as_str(), slot) {
                to_remove.push(key.clone());
            }
        }
        let mut freed = Vec::with_capacity(to_remove.len());
        for key in to_remove {
            if let Some(slot) = self.index.remove(&key) {
                self.free.push(slot);
                freed.push(slot);
            }
        }
        freed
    }

    #[inline(never)]
    fn clear(&mut self) {
        self.index.clear();
        self.free.clear();
    }

    #[inline(never)]
    fn into_sorted_slots(self) -> Vec<(String, usize)> {
        self.index.into_iter().collect()
    }

    #[inline(never)]
    fn into_value_slots(self) -> Vec<usize> {
        self.index.into_values().collect()
    }

    #[inline(never)]
    fn iter_index(&self) -> std::collections::btree_map::Iter<'_, String, usize> {
        self.index.iter()
    }
}

#[inline(never)]
fn next_index_entry<'a>(
    iter: &mut std::collections::btree_map::Iter<'a, String, usize>,
) -> Option<(&'a String, usize)> {
    iter.next().map(|(k, &slot)| (k, slot))
}

/// Deterministic `String`-keyed ordered map sharing one `BTreeMap<String, usize>`
/// instantiation across all value types `V`.
#[derive(Clone)]
pub struct StringMap<V> {
    idx: StringIndex,
    values: Vec<Option<V>>,
}

impl<V> Default for StringMap<V> {
    fn default() -> Self {
        Self::new()
    }
}

impl<V: fmt::Debug> fmt::Debug for StringMap<V> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_map().entries(self.iter()).finish()
    }
}

impl<V: PartialEq> PartialEq for StringMap<V> {
    fn eq(&self, other: &Self) -> bool {
        if self.len() != other.len() {
            return false;
        }
        self.iter().zip(other.iter()).all(|(a, b)| a == b)
    }
}

impl<V: Eq> Eq for StringMap<V> {}

impl<V> StringMap<V> {
    /// Creates an empty [`StringMap`].
    #[must_use]
    pub const fn new() -> Self {
        Self {
            idx: StringIndex {
                index: BTreeMap::new(),
                free: Vec::new(),
            },
            values: Vec::new(),
        }
    }

    /// Builds a [`StringMap`] incrementally from `(key, value)` pairs.
    #[must_use]
    pub fn from_pairs(iter: impl IntoIterator<Item = (String, V)>) -> Self {
        let mut map = Self::new();
        for (key, value) in iter {
            let _ = map.insert(key, value);
        }
        map
    }

    /// Returns the number of entries in the map.
    #[must_use]
    pub fn len(&self) -> usize {
        self.idx.index.len()
    }

    /// Returns `true` when the map holds no entries.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.idx.index.is_empty()
    }

    /// Removes all entries from the map.
    pub fn clear(&mut self) {
        self.idx.clear();
        self.values.clear();
    }

    /// Returns `true` if `key` is present.
    #[must_use]
    pub fn contains_key(&self, key: &str) -> bool {
        self.idx.contains(key)
    }

    /// Returns a shared reference to the value stored under `key`.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<&V> {
        let slot = self.idx.lookup(key)?;
        self.values.get(slot).and_then(Option::as_ref)
    }

    /// Returns a mutable reference to the value stored under `key`.
    #[must_use]
    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        let slot = self.idx.lookup(key)?;
        self.values.get_mut(slot).and_then(Option::as_mut)
    }

    /// Inserts `(key, value)`, returning the previous value if `key` existed.
    pub fn insert(&mut self, key: String, value: V) -> Option<V> {
        let len = self.values.len();
        let slot = self.idx.insert_slot(key, len);
        if slot == len {
            self.values.push(Some(value));
            None
        } else {
            self.values
                .get_mut(slot)
                .and_then(|cell| cell.replace(value))
        }
    }

    /// Removes and returns the value stored under `key`, if present.
    pub fn remove(&mut self, key: &str) -> Option<V> {
        let slot = self.idx.remove_slot(key)?;
        self.values.get_mut(slot).and_then(Option::take)
    }

    /// Removes and returns the entry with the lexicographically smallest key.
    pub fn pop_first(&mut self) -> Option<(String, V)> {
        let (key, slot) = self.idx.pop_first_slot()?;
        let value = self.values.get_mut(slot).and_then(Option::take)?;
        Some((key, value))
    }

    /// Returns a mutable reference to the value for `key`, inserting `V::default()`
    /// when absent.
    pub fn get_or_insert_default(&mut self, key: &str) -> Option<&mut V>
    where
        V: Default,
    {
        if !self.idx.contains(key) {
            let _ = self.insert(key.to_owned(), V::default());
        }
        self.get_mut(key)
    }

    /// Returns a mutable reference to the value for `key`, inserting `default()`
    /// when absent.
    pub fn get_or_insert_with(&mut self, key: &str, default: impl FnOnce() -> V) -> Option<&mut V> {
        if !self.idx.contains(key) {
            let _ = self.insert(key.to_owned(), default());
        }
        self.get_mut(key)
    }

    /// Retains only entries matching `predicate`.
    pub fn retain(&mut self, mut predicate: impl FnMut(&str, &mut V) -> bool) {
        let values = &mut self.values;
        let freed = self.idx.retain_slots(&mut |key, slot| {
            values
                .get_mut(slot)
                .and_then(Option::as_mut)
                .is_some_and(|val| predicate(key, val))
        });
        for slot in freed {
            if let Some(cell) = self.values.get_mut(slot) {
                *cell = None;
            }
        }
    }

    /// Iterates keys in ascending lexicographical order.
    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.idx.index.keys()
    }

    /// Iterates values in ascending key order.
    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.iter().map(|(_, v)| v)
    }

    /// Iterates mutable references to all values in arbitrary slab order
    /// (NOT key order — use [`Self::for_each_mut`] when key ordering matters).
    pub fn values_mut_unordered(&mut self) -> impl Iterator<Item = &mut V> {
        self.values.iter_mut().filter_map(Option::as_mut)
    }

    /// Iterates `(key, value)` pairs in ascending key order.
    #[must_use]
    pub fn iter(&self) -> StringMapIter<'_, V> {
        StringMapIter {
            index: self.idx.iter_index(),
            values: &self.values,
        }
    }

    /// Visits every `(key, &mut value)` pair in ascending key order.
    pub fn for_each_mut(&mut self, mut visit: impl FnMut(&str, &mut V)) {
        let mut iter = self.idx.iter_index();
        while let Some((key, slot)) = next_index_entry(&mut iter) {
            if let Some(val) = self.values.get_mut(slot).and_then(Option::as_mut) {
                visit(key.as_str(), val);
            }
        }
    }

    /// Consumes the map into a `Vec<(String, V)>` sorted in ascending key order.
    #[must_use]
    pub fn into_sorted_vec(mut self) -> Vec<(String, V)> {
        let slots = self.idx.into_sorted_slots();
        let mut out = Vec::with_capacity(slots.len());
        for (key, slot) in slots {
            if let Some(val) = self.values.get_mut(slot).and_then(Option::take) {
                out.push((key, val));
            }
        }
        out
    }

    /// Consumes the map into a `Vec<V>` ordered by ascending key.
    #[must_use]
    pub fn into_values_vec(mut self) -> Vec<V> {
        let slots = self.idx.into_value_slots();
        let mut out = Vec::with_capacity(slots.len());
        for slot in slots {
            if let Some(val) = self.values.get_mut(slot).and_then(Option::take) {
                out.push(val);
            }
        }
        out
    }
}

/// Ascending-key iterator over `(&String, &V)` entries in a [`StringMap`].
pub struct StringMapIter<'a, V> {
    index: std::collections::btree_map::Iter<'a, String, usize>,
    values: &'a [Option<V>],
}

impl<V> fmt::Debug for StringMapIter<'_, V> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StringMapIter").finish_non_exhaustive()
    }
}

impl<'a, V> Iterator for StringMapIter<'a, V> {
    type Item = (&'a String, &'a V);

    fn next(&mut self) -> Option<Self::Item> {
        while let Some((key, slot)) = next_index_entry(&mut self.index) {
            if let Some(val) = self.values.get(slot).and_then(Option::as_ref) {
                return Some((key, val));
            }
        }
        None
    }
}

impl<'a, V> IntoIterator for &'a StringMap<V> {
    type Item = (&'a String, &'a V);
    type IntoIter = StringMapIter<'a, V>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl<V> IntoIterator for StringMap<V> {
    type Item = (String, V);
    type IntoIter = std::vec::IntoIter<(String, V)>;

    fn into_iter(self) -> Self::IntoIter {
        self.into_sorted_vec().into_iter()
    }
}

impl<V> Extend<(String, V)> for StringMap<V> {
    fn extend<T: IntoIterator<Item = (String, V)>>(&mut self, iter: T) {
        for (k, v) in iter {
            let _ = self.insert(k, v);
        }
    }
}

impl<V> FromIterator<(String, V)> for StringMap<V> {
    fn from_iter<T: IntoIterator<Item = (String, V)>>(iter: T) -> Self {
        Self::from_pairs(iter)
    }
}

impl<V, const N: usize> From<[(String, V); N]> for StringMap<V> {
    fn from(entries: [(String, V); N]) -> Self {
        Self::from_pairs(entries)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn string_map_preserves_order_and_reuses_slots() {
        let mut map = StringMap::new();
        assert!(map.is_empty());
        assert_eq!(map.insert("b".to_owned(), 2), None);
        assert_eq!(map.insert("a".to_owned(), 1), None);
        assert_eq!(map.insert("c".to_owned(), 3), None);
        assert_eq!(map.insert("b".to_owned(), 20), Some(2));
        assert_eq!(map.remove("a"), Some(1));
        assert_eq!(map.insert("d".to_owned(), 4), None);
        assert_eq!(map.get("b"), Some(&20));
        assert_eq!(map.get("a"), None);
        let pairs: Vec<(&str, i32)> = map.iter().map(|(k, &v)| (k.as_str(), v)).collect();
        assert_eq!(pairs, vec![("b", 20), ("c", 3), ("d", 4)]);
        map.retain(|k, _| k != "c");
        if let Some(v) = map.get_or_insert_with("a", || 10) {
            *v += 1;
        }
        if let Some(v) = map.get_or_insert_with("a", || 999) {
            *v += 1;
        }
        let mut visited = Vec::new();
        map.for_each_mut(|k, v| {
            *v += 1;
            visited.push((k.to_owned(), *v));
        });
        assert_eq!(
            visited,
            vec![
                ("a".to_owned(), 13),
                ("b".to_owned(), 21),
                ("d".to_owned(), 5)
            ]
        );
        for v in map.values_mut_unordered() {
            *v *= 2;
        }
        let mut expected = StringMap::new();
        expected.insert("d".to_owned(), 10);
        expected.insert("b".to_owned(), 42);
        expected.insert("a".to_owned(), 26);
        assert_eq!(map, expected);
        assert_eq!(map.clone().into_values_vec(), vec![26, 42, 10]);
        assert_eq!(
            map.into_sorted_vec(),
            vec![
                ("a".to_owned(), 26),
                ("b".to_owned(), 42),
                ("d".to_owned(), 10)
            ]
        );
    }
}
