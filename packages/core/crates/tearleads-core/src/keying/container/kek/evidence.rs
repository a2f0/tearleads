//! What a container KEK verifier is handed that other verifiers accepted, as
//! `containerKekEvidence.ts` of `@tearleads/crypto` writes it.
//!
//! The current manifest crosses as an object: its `manifestHash`,
//! `containerId`, `containerKeyEpochId`, `epoch`, `parentContainerId`,
//! `creation` (what its event signed), `recipients`, and
//! `containerKeyPublicKey`, unless that crossed beside the evidence.
//!
//! A container's history has no limit a request could carry whole, so of a
//! manifest only what is read of it crosses. `@tearleads/crypto` says which
//! key epoch a manifest is at: one at the key epoch being verified crosses
//! as a list of where its container id is among the history's distinct
//! `containerIds`, its hash, its epoch, and an object of what the core reads
//! of it by name: its `creation` if the key epoch began at it, and its
//! `parentContainerId` and `recipients` if a wrap was made at it. One at
//! another key epoch is read only for its container and crosses as that
//! number alone, consecutive ones of one container as one. The core faults
//! on a manifest it must read and cannot.
//!
//! Each value is read as the JavaScript value it was and compared as the
//! TypeScript compared it.

use core::cmp::Ordering;

use super::epoch::PublicKeySource;
use crate::keying::container::grants::js::Operand;
use crate::keying::principal::policy::PrincipalPolicyDirectory;
use crate::keying::reader::SortKey;
use crate::keying::{JsArray, JsRecord, JsValue, KeyingRefusal, KeyingResult};

/// A plain error: evidence `@tearleads/crypto` did not write as it writes
/// evidence. The TypeScript would have thrown reading such a value.
pub(super) fn fault(problem: &str) -> KeyingRefusal {
    KeyingRefusal::error(["container KEK evidence ", problem].concat())
}

/// The count or position a number of evidence is: an integer from zero to
/// `max`. Any other value is none.
pub(super) fn count(value: JsValue<'_>, max: usize) -> Option<usize> {
    let number = value.as_number()?;
    // The first count that is not below the number, which is the number if
    // the number is a count.
    let (mut low, mut high) = (0, max);
    while low < high {
        let middle = low + (high - low) / 2;
        if as_number(middle) < number {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    (as_number(low).partial_cmp(&number) == Some(Ordering::Equal)).then_some(low)
}

fn as_number(count: usize) -> f64 {
    u32::try_from(count).map_or(f64::INFINITY, f64::from)
}

/// The value at `index` of `values`, for an index evidence holds as a number.
pub(super) fn at<'t>(
    values: &[JsValue<'t>],
    index: Option<JsValue<'t>>,
) -> KeyingResult<JsValue<'t>> {
    index
        .and_then(|index| count(index, values.len()))
        .and_then(|position| values.get(position))
        .copied()
        .ok_or_else(|| fault("names an id it does not hold"))
}

/// The items of the list `key` of evidence.
pub(super) fn list<'t>(value: JsValue<'t>, key: &str) -> KeyingResult<JsArray<'t>> {
    value
        .as_record()
        .and_then(|record| record.get(key).as_array())
        .ok_or_else(|| fault("holds a history that is no list"))
}

/// One verified manifest of the container at the key epoch being verified.
#[derive(Debug, Clone, Copy)]
pub(super) struct Authorized<'t> {
    pub(super) manifest_hash: JsValue<'t>,
    /// The manifest's epoch: which of the container's manifests it is.
    pub(super) epoch: JsValue<'t>,
    /// What crossed of the manifest by name, if anything did.
    named: Option<JsRecord<'t>>,
}

impl<'t> Authorized<'t> {
    /// What the manifest's event signed.
    pub(super) fn creation(self) -> KeyingResult<JsRecord<'t>> {
        self.named
            .and_then(|named| named.get("creation").as_record())
            .ok_or_else(|| fault("holds no creation of the manifest a key epoch began at"))
    }

    /// The manifest's parent container, and who its key is wrapped to.
    pub(super) fn recipients(self) -> KeyingResult<(JsValue<'t>, JsValue<'t>)> {
        let named = self
            .named
            .filter(|named| !named.get("recipients").is_undefined())
            .ok_or_else(|| fault("holds no recipients of a manifest a wrap is made at"))?;
        Ok((named.get("parentContainerId"), named.get("recipients")))
    }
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
        crate::canonical::sort_stable(&mut order);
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
    pub(super) current: JsRecord<'t>,
    /// The public key that manifest publishes.
    pub(super) public_key: PublicKeySource<'t, 'k>,
    /// The verified manifests before it, or `undefined`.
    pub(super) history: JsValue<'t>,
    /// The parent's key state, or a falsy value for none.
    pub(super) parent: JsValue<'t>,
    /// Whether the caller gave the parent's signed history.
    pub(super) has_parent_history: bool,
    /// Whether a child may be pinned to an epoch its parent has left.
    pub(super) allow_historical_parent_epoch: bool,
    /// The parent's signed lineage, where `@tearleads/crypto` gathered it.
    pub(super) parent_lineage: JsValue<'t>,
    /// Verified principal policy heads for reference matching, when crossing inline.
    pub(super) principal_policies: Option<PrincipalPolicyDirectory<'t>>,
}

impl<'t, 'k> Evidence<'t, 'k> {
    /// Reads evidence. `public_key` is the current manifest's public key
    /// where it crossed beside the evidence and not in it.
    pub(super) fn read(value: JsValue<'t>, public_key: Option<&'k str>) -> KeyingResult<Self> {
        let Some(record) = value.as_record() else {
            return Err(fault("is no object"));
        };
        let Some(current) = record.get("containerManifest").as_record() else {
            return Err(fault("holds a manifest that is none"));
        };
        let principal_policies = PrincipalPolicyDirectory::read(record.get("principalPolicies"))?;
        Ok(Self {
            public_key: public_key.map_or_else(
                || PublicKeySource::Value(current.get("containerKeyPublicKey")),
                PublicKeySource::Text,
            ),
            current,
            history: record.get("containerManifestHistory"),
            parent: record.get("parentKekState"),
            has_parent_history: record.get("hasParentHistory").is_truthy(),
            allow_historical_parent_epoch: record.get("allowHistoricalParentEpoch").is_truthy(),
            parent_lineage: record.get("parentLineage"),
            principal_policies,
        })
    }

    /// `buildAuthorizedContainerManifestMap`: the container's verified
    /// manifests that are at `epoch_id`, the current one last, and whether a
    /// manifest of another container ended the history before it.
    pub(super) fn authorized(&self) -> KeyingResult<(Vec<Authorized<'t>>, bool)> {
        let container_id = self.current.get("containerId");
        let mut authorized = Vec::new();
        if !self.history.is_undefined() {
            let container_ids: Vec<JsValue<'t>> =
                list(self.history, "containerIds")?.iter().collect();
            for manifest in list(self.history, "manifests")?.iter() {
                // A manifest at another key epoch is its container alone.
                let mut fields = manifest.as_array().into_iter().flat_map(JsArray::iter);
                let at_epoch = manifest.as_array().is_some();
                let container = if at_epoch {
                    fields.next()
                } else {
                    Some(manifest)
                };
                if !Operand::from(at(&container_ids, container)?).is(container_id) {
                    return Ok((authorized, true));
                }
                if !at_epoch {
                    continue;
                }
                let (Some(manifest_hash), Some(epoch)) = (fields.next(), fields.next()) else {
                    return Err(fault("holds a manifest of the key epoch without its hash"));
                };
                authorized.push(Authorized {
                    manifest_hash,
                    epoch,
                    named: fields.next().and_then(JsValue::as_record),
                });
            }
        }
        authorized.push(Authorized {
            manifest_hash: self.current.get("manifestHash"),
            epoch: self.current.get("epoch"),
            named: Some(self.current),
        });
        Ok((authorized, false))
    }
}
