//! Compact deterministic map from [`WriterKeyIdentity`] to raw ML-DSA-87 public
//! key bytes backed by [`tearleads_core::canonical::StringMap`].

use std::fmt;

use tearleads_core::canonical::StringMap;

use crate::sync::documents::document_sync_types::WriterKeyIdentity;

/// Compact map from [`WriterKeyIdentity`] to ML-DSA-87 public key bytes sharing
/// the single `StringMap` index tree instead of a separate `BTreeMap`
/// monomorphization in WASM bundles.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WriterKeyMap {
    inner: StringMap<(WriterKeyIdentity, Vec<u8>)>,
}

// Length-prefixed encoding is injective even if user/device IDs contain `:` or `|`.
fn encode_key(id: &WriterKeyIdentity) -> String {
    format!(
        "{}:{}|{}:{}|{}",
        id.writer_user_id.len(),
        id.writer_user_id,
        id.writer_device_id.len(),
        id.writer_device_id,
        id.writer_key_fingerprint,
    )
}

impl WriterKeyMap {
    /// Creates an empty [`WriterKeyMap`].
    #[must_use]
    pub const fn new() -> Self {
        Self {
            inner: StringMap::new(),
        }
    }

    /// Returns the number of stored signer keys.
    #[must_use]
    pub fn len(&self) -> usize {
        self.inner.len()
    }

    /// Returns `true` when empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.inner.is_empty()
    }

    /// Returns `true` when `id` is registered.
    #[must_use]
    pub fn contains_key(&self, id: &WriterKeyIdentity) -> bool {
        self.inner.contains_key(&encode_key(id))
    }

    /// Returns the public key bytes registered for `id`.
    #[must_use]
    pub fn get(&self, id: &WriterKeyIdentity) -> Option<&Vec<u8>> {
        self.inner.get(&encode_key(id)).map(|(_, pk)| pk)
    }

    /// Inserts or replaces the public key bytes for `id`.
    pub fn insert(&mut self, id: WriterKeyIdentity, pk: Vec<u8>) -> Option<Vec<u8>> {
        let key = encode_key(&id);
        self.inner.insert(key, (id, pk)).map(|(_, old)| old)
    }

    /// Retains only entries matching `predicate`.
    pub fn retain(&mut self, mut predicate: impl FnMut(&WriterKeyIdentity, &mut Vec<u8>) -> bool) {
        self.inner.retain(|_, (id, pk)| predicate(id, pk));
    }

    /// Iterates `(&WriterKeyIdentity, &Vec<u8>)` entries in deterministic order.
    #[must_use]
    pub fn iter(&self) -> WriterKeyMapIter<'_> {
        WriterKeyMapIter {
            inner: self.inner.iter(),
        }
    }
}

/// Deterministic iterator over `(&WriterKeyIdentity, &Vec<u8>)` in [`WriterKeyMap`].
pub struct WriterKeyMapIter<'a> {
    inner: tearleads_core::canonical::StringMapIter<'a, (WriterKeyIdentity, Vec<u8>)>,
}

impl fmt::Debug for WriterKeyMapIter<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WriterKeyMapIter").finish_non_exhaustive()
    }
}

impl<'a> Iterator for WriterKeyMapIter<'a> {
    type Item = (&'a WriterKeyIdentity, &'a Vec<u8>);

    fn next(&mut self) -> Option<Self::Item> {
        self.inner.next().map(|(_, (id, pk))| (id, pk))
    }
}

impl<'a> IntoIterator for &'a WriterKeyMap {
    type Item = (&'a WriterKeyIdentity, &'a Vec<u8>);
    type IntoIter = WriterKeyMapIter<'a>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl IntoIterator for WriterKeyMap {
    type Item = (WriterKeyIdentity, Vec<u8>);
    type IntoIter = std::vec::IntoIter<(WriterKeyIdentity, Vec<u8>)>;

    fn into_iter(self) -> Self::IntoIter {
        self.inner.into_values_vec().into_iter()
    }
}

impl Extend<(WriterKeyIdentity, Vec<u8>)> for WriterKeyMap {
    fn extend<T: IntoIterator<Item = (WriterKeyIdentity, Vec<u8>)>>(&mut self, iter: T) {
        for (id, pk) in iter {
            let _ = self.insert(id, pk);
        }
    }
}

impl FromIterator<(WriterKeyIdentity, Vec<u8>)> for WriterKeyMap {
    fn from_iter<T: IntoIterator<Item = (WriterKeyIdentity, Vec<u8>)>>(iter: T) -> Self {
        let mut map = Self::new();
        map.extend(iter);
        map
    }
}

impl<const N: usize> From<[(WriterKeyIdentity, Vec<u8>); N]> for WriterKeyMap {
    fn from(entries: [(WriterKeyIdentity, Vec<u8>); N]) -> Self {
        entries.into_iter().collect()
    }
}
