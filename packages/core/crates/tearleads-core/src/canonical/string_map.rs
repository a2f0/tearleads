//! Compact deterministic string-keyed ordered map backed by a single shared
//! `BTreeMap<String, usize>` index and a `Vec<Option<V>>` value slab.
//!
//! Preserves `O(log n)` lookup/insert/remove and exact ascending key iteration
//! order while eliminating per-value-type `alloc::collections::btree`
//! monomorphization bloat in WASM bundles.

use std::collections::BTreeMap;
use std::fmt;

/// Deterministic `String`-keyed ordered map sharing one `BTreeMap<String, usize>`
/// instantiation across all value types `V`.
#[derive(Clone)]
pub struct StringMap<V> {
    index: BTreeMap<String, usize>,
    values: Vec<Option<V>>,
    free: Vec<usize>,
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
            index: BTreeMap::new(),
            values: Vec::new(),
            free: Vec::new(),
        }
    }

    /// Returns the number of entries in the map.
    #[must_use]
    pub fn len(&self) -> usize {
        self.index.len()
    }

    /// Returns `true` when the map holds no entries.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.index.is_empty()
    }

    /// Removes all entries from the map.
    pub fn clear(&mut self) {
        self.index.clear();
        self.values.clear();
        self.free.clear();
    }

    /// Returns `true` if `key` is present.
    #[must_use]
    pub fn contains_key(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }

    /// Returns a shared reference to the value stored under `key`.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<&V> {
        let &slot = self.index.get(key)?;
        self.values.get(slot).and_then(Option::as_ref)
    }

    /// Returns a mutable reference to the value stored under `key`.
    #[must_use]
    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        let &slot = self.index.get(key)?;
        self.values.get_mut(slot).and_then(Option::as_mut)
    }

    /// Inserts `(key, value)`, returning the previous value if `key` existed.
    pub fn insert(&mut self, key: String, value: V) -> Option<V> {
        if let Some(&slot) = self.index.get(&key) {
            return self
                .values
                .get_mut(slot)
                .and_then(|cell| cell.replace(value));
        }
        let slot = if let Some(reused) = self.free.pop() {
            if let Some(cell) = self.values.get_mut(reused) {
                *cell = Some(value);
                reused
            } else {
                let idx = self.values.len();
                self.values.push(Some(value));
                idx
            }
        } else {
            let idx = self.values.len();
            self.values.push(Some(value));
            idx
        };
        let _ = self.index.insert(key, slot);
        None
    }

    /// Removes and returns the value stored under `key`, if present.
    pub fn remove(&mut self, key: &str) -> Option<V> {
        let slot = self.index.remove(key)?;
        self.free.push(slot);
        self.values.get_mut(slot).and_then(Option::take)
    }

    /// Returns a mutable reference to the value for `key`, inserting `default()`
    /// when absent.
    pub fn get_or_insert_with(&mut self, key: &str, default: impl FnOnce() -> V) -> Option<&mut V> {
        if !self.index.contains_key(key) {
            let _ = self.insert(key.to_owned(), default());
        }
        self.get_mut(key)
    }

    /// Retains only entries matching `predicate`.
    pub fn retain(&mut self, mut predicate: impl FnMut(&str, &mut V) -> bool) {
        let mut to_remove = Vec::new();
        for (key, &slot) in &self.index {
            let keep = self
                .values
                .get_mut(slot)
                .and_then(Option::as_mut)
                .is_some_and(|val| predicate(key.as_str(), val));
            if !keep {
                to_remove.push(key.clone());
            }
        }
        for key in to_remove {
            let _ = self.remove(&key);
        }
    }

    /// Iterates keys in ascending lexicographical order.
    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.index.keys()
    }

    /// Iterates values in ascending key order.
    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.index
            .values()
            .filter_map(|&slot| self.values.get(slot).and_then(Option::as_ref))
    }

    /// Iterates mutable references to all values in arbitrary slab order
    /// (NOT key order — use [`Self::for_each_mut`] when key ordering matters).
    pub fn values_mut_unordered(&mut self) -> impl Iterator<Item = &mut V> {
        self.values.iter_mut().filter_map(Option::as_mut)
    }

    /// Iterates `(key, value)` pairs in ascending key order.
    pub fn iter(&self) -> impl Iterator<Item = (&String, &V)> {
        self.index.iter().filter_map(|(key, &slot)| {
            self.values
                .get(slot)
                .and_then(Option::as_ref)
                .map(|val| (key, val))
        })
    }

    /// Visits every `(key, &mut value)` pair in ascending key order.
    pub fn for_each_mut(&mut self, mut visit: impl FnMut(&str, &mut V)) {
        for (key, &slot) in &self.index {
            if let Some(val) = self.values.get_mut(slot).and_then(Option::as_mut) {
                visit(key.as_str(), val);
            }
        }
    }

    /// Consumes the map into a `Vec<(String, V)>` sorted in ascending key order.
    #[must_use]
    pub fn into_sorted_vec(mut self) -> Vec<(String, V)> {
        let mut out = Vec::with_capacity(self.index.len());
        for (key, slot) in self.index {
            if let Some(val) = self.values.get_mut(slot).and_then(Option::take) {
                out.push((key, val));
            }
        }
        out
    }

    /// Consumes the map into a `Vec<V>` ordered by ascending key.
    #[must_use]
    pub fn into_values_vec(mut self) -> Vec<V> {
        let mut out = Vec::with_capacity(self.index.len());
        for slot in self.index.into_values() {
            if let Some(val) = self.values.get_mut(slot).and_then(Option::take) {
                out.push(val);
            }
        }
        out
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
