//! What a container KEK verifier is handed that other verifiers accepted, as
//! `containerKekEvidence.ts` of `@tearleads/crypto` writes it.
//!
//! A manifest crosses as an object of the fields the TypeScript read of it:
//! `manifestHash`, `containerId`, `containerKeyEpochId`, `organizationId`,
//! `parentContainerId`, `parentManifestHash`, `eventHash`, and
//! `dependencyManifestHashes`; for a manifest of the container itself also
//! `epoch`, `eventType`, and, where the core derives who its key is wrapped
//! to, `recipients`; for the current one `containerKeyPublicKey`, unless that
//! crossed beside the evidence; and for a
//! manifest of the parent's lineage `previousManifestHash`. Each value is
//! read as the JavaScript value it was and compared as the TypeScript
//! compared it.

use super::epoch::PublicKeySource;
use crate::keying::container::grants::js::Operand;
use crate::keying::reader::SortKey;
use crate::keying::{JsRecord, JsValue, KeyingRefusal, KeyingResult};

/// One verified manifest, as the fields of it that crossed.
#[derive(Debug, Clone, Copy)]
pub(super) struct Manifest<'t>(JsRecord<'t>);

impl<'t> Manifest<'t> {
    pub(super) fn read(value: JsValue<'t>) -> KeyingResult<Self> {
        value
            .as_record()
            .map(Self)
            .ok_or_else(|| fault("holds a manifest that is none"))
    }

    /// A field of the manifest, or `undefined` if it did not cross.
    pub(super) fn get(self, key: &str) -> JsValue<'t> {
        self.0.get(key)
    }

    pub(super) fn hash(self) -> JsValue<'t> {
        self.get("manifestHash")
    }

    pub(super) fn container_key_epoch_id(self) -> JsValue<'t> {
        self.get("containerKeyEpochId")
    }

    /// Whether `self[key] === other`.
    pub(super) fn is(self, key: &str, other: impl Into<Operand<'t>>) -> bool {
        Operand::from(self.get(key)).is(other)
    }
}

/// A plain error: evidence `@tearleads/crypto` did not write as it writes
/// evidence. The TypeScript would have thrown reading such a value.
pub(super) fn fault(problem: &str) -> KeyingRefusal {
    KeyingRefusal::error(["container KEK evidence ", problem].concat())
}

/// The manifests of a list of evidence. A list that did not cross is empty.
pub(super) fn manifests(list: JsValue<'_>) -> KeyingResult<Vec<Manifest<'_>>> {
    if list.is_undefined() {
        return Ok(Vec::new());
    }
    let Some(list) = list.as_array() else {
        return Err(fault("holds a history that is no list"));
    };
    list.iter().map(Manifest::read).collect()
}

/// Texts by where each is in a list, as the `Map` or `Set` the TypeScript
/// keys by them: of two that are one text, the later is the one found. A
/// value that is no text is not in it: nothing an artifact holds equals one.
#[derive(Debug)]
pub(super) struct TextIndex(Vec<(SortKey, usize)>);

impl TextIndex {
    pub(super) fn new(texts: &[JsValue<'_>]) -> Self {
        let mut order: Vec<(SortKey, usize)> = texts
            .iter()
            .zip(0..)
            .filter_map(|(text, index)| Some((SortKey::from(text.as_string()?), index)))
            .collect();
        order.sort();
        Self(order)
    }

    /// Where `text` is in the list, if it is.
    pub(super) fn position(&self, text: Operand<'_>) -> Option<usize> {
        let key = SortKey::from(text.text()?);
        let end = self.0.partition_point(|entry| entry.0 <= key);
        let (found, index) = self.0.get(end.checked_sub(1)?)?;
        (*found == key).then_some(*index)
    }

    /// Where the first text is, in the order of the list, that an earlier
    /// one equals.
    pub(super) fn first_repeat(&self) -> Option<usize> {
        self.0
            .windows(2)
            .filter_map(|pair| match pair {
                [earlier, later] if earlier.0 == later.0 => Some(later.1),
                _ => None,
            })
            .min()
    }
}

/// Manifests by their hash.
#[derive(Debug)]
pub(super) struct ManifestIndex<'m, 't> {
    manifests: &'m [Manifest<'t>],
    hashes: TextIndex,
}

impl<'m, 't> ManifestIndex<'m, 't> {
    pub(super) fn new(manifests: &'m [Manifest<'t>]) -> Self {
        let hashes: Vec<JsValue<'t>> = manifests.iter().map(|manifest| manifest.hash()).collect();
        Self {
            manifests,
            hashes: TextIndex::new(&hashes),
        }
    }

    /// Where the manifest under `hash` is in the list, if one is.
    pub(super) fn position(&self, hash: Operand<'t>) -> Option<usize> {
        self.hashes.position(hash)
    }

    /// The manifest under `hash`, if one is.
    pub(super) fn get(&self, hash: Operand<'t>) -> Option<Manifest<'t>> {
        self.position(hash)
            .and_then(|index| self.manifests.get(index))
            .copied()
    }

    /// The first manifest, in the order of the list, that an earlier one
    /// shares its hash with.
    pub(super) fn first_repeat(&self) -> Option<usize> {
        self.hashes.first_repeat()
    }
}

/// The parent's key state as a child binds it.
#[derive(Debug, Clone)]
pub(super) struct ParentBinding<'t> {
    pub(super) container_id: JsValue<'t>,
    pub(super) container_key_epoch_id: JsValue<'t>,
    pub(super) key_epoch_hash: EpochHash<'t>,
}

impl<'t> ParentBinding<'t> {
    /// The binding a caller's parent key state is, or `None` for a falsy
    /// value: no parent key state.
    pub(super) fn cited(parent: JsValue<'t>) -> KeyingResult<Option<Self>> {
        if !parent.is_truthy() {
            return Ok(None);
        }
        let Some(parent) = parent.as_record() else {
            return Err(fault("holds a parent key state that is none"));
        };
        Ok(Some(Self {
            container_id: parent.get("containerId"),
            container_key_epoch_id: parent.get("containerKeyEpochId"),
            key_epoch_hash: EpochHash::Cited(parent.get("keyEpochHash")),
        }))
    }
}

/// The hash of a parent's key epoch: as the caller's verified state holds
/// it, or as the core derived it from the parent's signed lineage.
#[derive(Debug, Clone)]
pub(super) enum EpochHash<'t> {
    Cited(JsValue<'t>),
    Resolved(String),
}

/// Everything a container KEK state is verified against.
#[derive(Debug)]
pub(super) struct Evidence<'t, 'k> {
    /// The container's current manifest.
    pub(super) current: Manifest<'t>,
    /// The public key that manifest publishes.
    pub(super) public_key: PublicKeySource<'t, 'k>,
    /// The verified manifests before it.
    pub(super) history: Vec<Manifest<'t>>,
    /// The parent's key state, or a falsy value for none.
    pub(super) parent: JsValue<'t>,
    /// The parent's signed lineage, and whether the caller gave one.
    pub(super) parent_history: Vec<Manifest<'t>>,
    pub(super) has_parent_history: bool,
    /// Whether a child may be pinned to an epoch its parent has left.
    pub(super) allow_historical_parent_epoch: bool,
}

impl<'t, 'k> Evidence<'t, 'k> {
    /// Reads evidence. `public_key` is the current manifest's public key
    /// where it crossed beside the evidence and not in it.
    pub(super) fn read(value: JsValue<'t>, public_key: Option<&'k str>) -> KeyingResult<Self> {
        let Some(record) = value.as_record() else {
            return Err(fault("is no object"));
        };
        let parent_history = record.get("parentManifestHistory");
        let current = Manifest::read(record.get("containerManifest"))?;
        Ok(Self {
            public_key: public_key.map_or_else(
                || PublicKeySource::Value(current.get("containerKeyPublicKey")),
                PublicKeySource::Text,
            ),
            current,
            history: manifests(record.get("containerManifestHistory"))?,
            parent: record.get("parentKekState"),
            has_parent_history: !parent_history.is_undefined(),
            parent_history: manifests(parent_history)?,
            allow_historical_parent_epoch: record.get("allowHistoricalParentEpoch").is_truthy(),
        })
    }
}
