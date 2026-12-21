//! Compact deterministic string set backed by the same shared
//! `BTreeMap<String, usize>` instantiation used by [`super::StringMap`].
//!
//! Preserves `O(log n)` lookup/insert/remove and exact ascending key iteration
//! order while avoiding separate `BTreeSet<String>` and `BTreeSet<&str>`
//! monomorphizations in WASM bundles.

use std::collections::BTreeMap;
use std::collections::btree_map::Keys;
use std::fmt;

/// Deterministic ordered `String` set sharing `StringMap`'s single
/// `BTreeMap<String, usize>` monomorphization.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct StringSet {
    index: BTreeMap<String, usize>,
}

impl fmt::Debug for StringSet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_set().entries(self.iter()).finish()
    }
}

impl StringSet {
    /// Creates an empty [`StringSet`].
    #[must_use]
    pub const fn new() -> Self {
        Self {
            index: BTreeMap::new(),
        }
    }

    /// Returns the number of elements in the set.
    #[must_use]
    pub fn len(&self) -> usize {
        self.index.len()
    }

    /// Returns `true` when the set holds no elements.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.index.is_empty()
    }

    /// Removes all elements from the set.
    #[inline(never)]
    pub fn clear(&mut self) {
        self.index.clear();
    }

    /// Returns `true` if `value` is present.
    #[inline(never)]
    #[must_use]
    pub fn contains(&self, value: &str) -> bool {
        self.index.contains_key(value)
    }

    /// Inserts `value`, returning `true` if it was not already present.
    #[inline(never)]
    pub fn insert(&mut self, value: String) -> bool {
        self.index.insert(value, 0).is_none()
    }

    /// Inserts `value` by cloning only if not already present, returning `true`
    /// if inserted.
    #[inline(never)]
    pub fn insert_str(&mut self, value: &str) -> bool {
        if self.index.contains_key(value) {
            return false;
        }
        self.index.insert(value.to_owned(), 0).is_none()
    }

    /// Removes `value`, returning `true` if it was present.
    #[inline(never)]
    pub fn remove(&mut self, value: &str) -> bool {
        self.index.remove(value).is_some()
    }

    /// Removes and returns the lexicographically smallest element.
    #[inline(never)]
    pub fn pop_first(&mut self) -> Option<String> {
        self.index.pop_first().map(|(k, _)| k)
    }

    /// Returns the lexicographically smallest element, if non-empty.
    #[inline(never)]
    #[must_use]
    pub fn first(&self) -> Option<&String> {
        self.index.first_key_value().map(|(k, _)| k)
    }

    /// Returns the lexicographically largest element, if non-empty.
    #[inline(never)]
    #[must_use]
    pub fn last(&self) -> Option<&String> {
        self.index.last_key_value().map(|(k, _)| k)
    }

    /// Iterates elements in ascending lexicographical order.
    #[inline(never)]
    pub fn iter(&self) -> Keys<'_, String, usize> {
        self.index.keys()
    }

    /// Retains only elements matching `predicate`.
    pub fn retain(&mut self, mut predicate: impl FnMut(&str) -> bool) {
        self.retain_dyn(&mut predicate);
    }

    #[inline(never)]
    fn retain_dyn(&mut self, predicate: &mut dyn FnMut(&str) -> bool) {
        self.index.retain(|k, _| predicate(k.as_str()));
    }

    /// Returns `true` if `self` and `other` share no elements.
    #[inline(never)]
    #[must_use]
    pub fn is_disjoint(&self, other: &Self) -> bool {
        self.index.keys().all(|k| !other.index.contains_key(k))
    }

    /// Returns `true` if every element of `self` is contained in `other`.
    #[inline(never)]
    #[must_use]
    pub fn is_subset(&self, other: &Self) -> bool {
        self.index.keys().all(|k| other.index.contains_key(k))
    }

    /// Iterates elements present in `self` and absent from `other` in
    /// ascending lexicographical order.
    #[inline(never)]
    #[must_use]
    pub fn difference<'a>(&'a self, other: &'a Self) -> StringSetDifference<'a> {
        StringSetDifference {
            iter: self.index.keys(),
            other,
        }
    }

    /// Consumes the set into a `Vec<String>` in ascending lexicographical order.
    #[inline(never)]
    #[must_use]
    pub fn into_vec(self) -> Vec<String> {
        self.index.into_keys().collect()
    }
}

/// Ascending iterator over elements in one [`StringSet`] and absent from another.
pub struct StringSetDifference<'a> {
    iter: Keys<'a, String, usize>,
    other: &'a StringSet,
}

impl fmt::Debug for StringSetDifference<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StringSetDifference")
            .finish_non_exhaustive()
    }
}

impl<'a> Iterator for StringSetDifference<'a> {
    type Item = &'a String;

    #[inline(never)]
    fn next(&mut self) -> Option<Self::Item> {
        self.iter
            .by_ref()
            .find(|&key| !self.other.index.contains_key(key.as_str()))
    }
}

impl<'a> IntoIterator for &'a StringSet {
    type Item = &'a String;
    type IntoIter = Keys<'a, String, usize>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl IntoIterator for StringSet {
    type Item = String;
    type IntoIter = std::vec::IntoIter<String>;

    fn into_iter(self) -> Self::IntoIter {
        self.into_vec().into_iter()
    }
}

impl Extend<String> for StringSet {
    fn extend<T: IntoIterator<Item = String>>(&mut self, iter: T) {
        for item in iter {
            let _ = self.insert(item);
        }
    }
}

impl<'a> Extend<&'a str> for StringSet {
    fn extend<T: IntoIterator<Item = &'a str>>(&mut self, iter: T) {
        for item in iter {
            let _ = self.insert_str(item);
        }
    }
}

impl FromIterator<String> for StringSet {
    fn from_iter<T: IntoIterator<Item = String>>(iter: T) -> Self {
        let mut set = Self::new();
        for item in iter {
            let _ = set.insert(item);
        }
        set
    }
}

impl<'a> FromIterator<&'a str> for StringSet {
    fn from_iter<T: IntoIterator<Item = &'a str>>(iter: T) -> Self {
        let mut set = Self::new();
        for item in iter {
            let _ = set.insert_str(item);
        }
        set
    }
}

impl<const N: usize> From<[String; N]> for StringSet {
    fn from(items: [String; N]) -> Self {
        let mut set = Self::new();
        for item in items {
            let _ = set.insert(item);
        }
        set
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn string_set_preserves_order_and_set_operations() {
        let mut set = StringSet::new();
        assert!(set.is_empty());
        assert!(set.insert("b".to_owned()));
        assert!(!set.insert("b".to_owned()));
        assert!(set.insert_str("a"));
        assert!(!set.insert_str("a"));
        assert!(set.insert("c".to_owned()));
        assert_eq!(set.len(), 3);
        assert_eq!(set.first().map(String::as_str), Some("a"));
        assert_eq!(set.last().map(String::as_str), Some("c"));
        assert!(set.contains("b"));
        assert!(set.remove("b"));
        assert!(!set.remove("b"));
        set.retain(|k| k != "c");
        assert_eq!(
            set.iter().map(String::as_str).collect::<Vec<_>>(),
            vec!["a"]
        );
        assert_eq!(set.pop_first().as_deref(), Some("a"));
        assert!(set.is_empty());

        let a: StringSet = ["b".to_owned(), "a".to_owned()].into_iter().collect();
        let b = StringSet::from(["a".to_owned(), "b".to_owned(), "c".to_owned()]);
        let c = StringSet::from(["d".to_owned()]);
        assert!(a.is_subset(&b));
        assert!(!b.is_subset(&a));
        assert!(a.is_disjoint(&c));
        assert!(!a.is_disjoint(&b));
        assert_eq!(
            b.difference(&a).map(String::as_str).collect::<Vec<_>>(),
            vec!["c"]
        );
        assert_eq!(a.into_vec(), vec!["a".to_owned(), "b".to_owned()]);
    }
}
