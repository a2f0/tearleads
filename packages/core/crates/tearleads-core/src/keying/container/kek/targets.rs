//! The container keys a document's content key is wrapped to:
//! `documentKeyTargets.ts` of `@tearleads/crypto`.
//!
//! A document's content key is wrapped once to the key of each container the
//! document is linked to. A target names the container, the manifest its key
//! state was verified at, and the key epoch the wrap is made to.
//!
//! [`derive_document_kek_targets`] reads the verified values it is handed as
//! evidence `contentKeyTargetEvidence.ts` writes: an object of
//!
//! - `document`: the document's organization and its `linkedContainerIds`;
//! - `containerManifests`: of each verified container manifest its
//!   container, organization, hash, and key epoch id, in that order;
//! - `containerKekStates`: of each verified key state its container, the
//!   manifest it was verified at, and its key epoch's id and number.
//!
//! Each value is read as the JavaScript value it was and compared as the
//! TypeScript compared it.

use super::evidence::{TextIndex, fault};
use crate::canonical::KeyingHashDomain;
use crate::keying::container::grants::js::Operand;
use crate::keying::container::grants::sort_unique;
use crate::keying::reader::{
    Field, SortKey, assert_exact_keys, hash_value, positive_integer_value, string_value,
};
use crate::keying::{
    Draft, JsRecord, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
};

const DOCUMENT_TARGET: &str = "document content-key target";
const DOCUMENT_TARGETS: &str = "document content-key targets contains a duplicate";

/// One container key a content key is wrapped to.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ContainerKekTarget<'t> {
    /// The container.
    pub container_id: JsString<'t>,
    /// The manifest the container's key state was verified at.
    pub container_manifest_hash: &'t str,
    /// The id of the key epoch the wrap is made to.
    pub container_key_epoch_id: JsString<'t>,
    /// Which of the container's key epochs that is, counted from one.
    pub container_key_epoch: f64,
}

/// The fields of a target, in the order the TypeScript reads them: the
/// container, its manifest hash, its key epoch's id, and that epoch's number.
pub(super) type TargetFields<'t> = [JsValue<'t>; 4];

impl<'t> ContainerKekTarget<'t> {
    /// The target `fields` hold, each read as the property of a `label`.
    pub(super) fn of(fields: TargetFields<'t>, label: &str) -> KeyingResult<Self> {
        let [container_id, manifest_hash, key_epoch_id, key_epoch] = fields;
        let field = |key| Field { label, key };
        Ok(Self {
            container_id: string_value(container_id, field("containerId"))?,
            container_manifest_hash: hash_value(manifest_hash, field("containerManifestHash"))?,
            container_key_epoch_id: string_value(key_epoch_id, field("containerKeyEpochId"))?,
            container_key_epoch: positive_integer_value(key_epoch, field("containerKeyEpoch"))?,
        })
    }

    /// The fields of a target as `record` holds them.
    pub(super) fn fields(record: JsRecord<'t>) -> TargetFields<'t> {
        [
            record.get("containerId"),
            record.get("containerManifestHash"),
            record.get("containerKeyEpochId"),
            record.get("containerKeyEpoch"),
        ]
    }

    /// `normalizeContainerKekTarget`: the document content-key target
    /// `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a target requires,
    /// in the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "containerId",
                "containerKeyEpoch",
                "containerKeyEpochId",
                "containerManifestHash",
            ],
            DOCUMENT_TARGET,
        )?;
        Self::of(Self::fields(record), DOCUMENT_TARGET)
    }

    /// `containerKekTargetKey`: what a list holds one target of.
    #[must_use]
    pub fn key(&self) -> SortKey {
        SortKey::from(self.container_id)
            .then(":")
            .then(self.container_key_epoch_id)
    }

    /// The target's properties as the TypeScript hands them to the
    /// serializer.
    pub(super) fn entries(&self) -> [(&'t str, Draft<'t>); 4] {
        [
            ("containerId", self.container_id.into()),
            ("containerManifestHash", self.container_manifest_hash.into()),
            ("containerKeyEpochId", self.container_key_epoch_id.into()),
            ("containerKeyEpoch", self.container_key_epoch.into()),
        ]
    }

    /// The target as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object(self.entries())
    }
}

/// Document content-key targets in the canonical order of their keys.
fn sort_targets(targets: Vec<ContainerKekTarget<'_>>) -> KeyingResult<Vec<ContainerKekTarget<'_>>> {
    let keys = targets.iter().map(ContainerKekTarget::key).collect();
    sort_unique(targets, keys, DOCUMENT_TARGETS)
}

/// The hash of targets that are in order, framed under
/// `tearleads.keying.document-content-key-targets`.
fn target_hash(targets: &[ContainerKekTarget<'_>]) -> KeyingResult<[u8; 32]> {
    domain_hash(
        KeyingHashDomain::DocumentContentKeyTargets,
        Draft::Array(targets.iter().map(ContainerKekTarget::draft).collect()),
    )
}

/// The items of the list `value` holds. A value that is no list is a plain
/// error: the TypeScript would have thrown reading one.
pub(super) fn items(value: JsValue<'_>) -> KeyingResult<Vec<JsValue<'_>>> {
    value
        .as_array()
        .map(|list| list.iter().collect())
        .ok_or_else(|| fault("holds a list that is none"))
}

/// `computeDocumentContentKeyTargetHash`: the hash a document content-key
/// bundle's targets are named by.
///
/// # Errors
///
/// A plain error for a value that is no list; the first refusal a target
/// gets, in the order of `targets`; `duplicate_entry` if two are one
/// container's key epoch; then the serializer's refusal of an id that is not
/// well-formed Unicode.
pub fn document_content_key_target_hash(targets: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let targets = items(targets)?
        .into_iter()
        .map(ContainerKekTarget::normalize)
        .collect::<KeyingResult<Vec<_>>>()?;
    target_hash(&sort_targets(targets)?)
}

/// Rows of evidence by the text each begins with, as the `Map` the
/// TypeScript keys verified values by.
#[derive(Debug)]
pub(super) struct Rows<'t> {
    rows: Vec<JsValue<'t>>,
    index: TextIndex,
}

impl<'t> Rows<'t> {
    /// The rows of the list `value` holds.
    ///
    /// # Errors
    ///
    /// `duplicate_entry`, with `duplicate` as its message, if two rows begin
    /// with one text.
    pub(super) fn read(value: JsValue<'t>, duplicate: &str) -> KeyingResult<Self> {
        let rows = items(value)?;
        // A row that is none has no text to be found by: it stands for itself.
        let ids: Vec<JsValue<'t>> = rows
            .iter()
            .map(|row| {
                row.as_array()
                    .and_then(|row| row.iter().next())
                    .unwrap_or(*row)
            })
            .collect();
        let index = TextIndex::new(&ids);
        if index.first_repeat().is_some() {
            return refuse(KeyingVerificationCode::DuplicateEntry, duplicate);
        }
        Ok(Self { rows, index })
    }

    /// The row that begins with `id`, as its first `N` values.
    pub(super) fn get<const N: usize>(&self, id: JsValue<'t>) -> Option<[JsValue<'t>; N]> {
        let row = self.rows.get(self.index.position(id.into())?)?;
        row_of(*row)
    }
}

/// The first `N` values of the row `value` holds, if it holds as many.
pub(super) fn row_of<const N: usize>(value: JsValue<'_>) -> Option<[JsValue<'_>; N]> {
    let mut values = value.as_array()?.iter();
    let mut row = [value; N];
    for slot in &mut row {
        *slot = values.next()?;
    }
    Some(row)
}

/// The verified containers a document may be linked to.
#[derive(Debug)]
pub(super) struct Containers<'t> {
    manifests: Rows<'t>,
    kek_states: Rows<'t>,
}

impl<'t> Containers<'t> {
    /// `uniqueContainerManifestMap` and `uniqueContainerKekStateMap`: the
    /// containers `evidence` holds.
    ///
    /// # Errors
    ///
    /// `duplicate_entry` for two manifests of one container, then for two
    /// key states of one.
    pub(super) fn read(evidence: JsRecord<'t>) -> KeyingResult<Self> {
        Ok(Self {
            manifests: Rows::read(
                evidence.get("containerManifests"),
                "document KEK target derivation contains a duplicate container manifest",
            )?,
            kek_states: Rows::read(
                evidence.get("containerKekStates"),
                "document KEK target derivation contains a duplicate container KEK state",
            )?,
        })
    }

    /// `deriveLinkedDocumentKekTarget`: the fields of the target of a link
    /// to `container_id`, of a document of `organization_id`.
    fn target(
        &self,
        container_id: JsValue<'t>,
        organization_id: JsValue<'t>,
    ) -> KeyingResult<TargetFields<'t>> {
        let (Some(manifest), Some(kek_state)) = (
            self.manifests.get(container_id),
            self.kek_states.get(container_id),
        ) else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "document KEK target derivation is missing a linked container target",
            );
        };
        let [_, manifest_organization, manifest_hash, manifest_epoch_id] = manifest;
        let [_, verified_at, key_epoch_id, key_epoch] = kek_state;
        // The key state was found by the container the link names.
        if !Operand::from(manifest_organization).is(organization_id) {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "document KEK target belongs to the wrong document organization or container",
            );
        }
        if !Operand::from(verified_at).is(manifest_hash) {
            return refuse(
                KeyingVerificationCode::StalePredecessor,
                "document KEK target container manifest is stale",
            );
        }
        if manifest_epoch_id.is_null() || !Operand::from(key_epoch_id).is(manifest_epoch_id) {
            return refuse(
                KeyingVerificationCode::KeyEpochReuse,
                "document KEK target container key epoch does not match the manifest",
            );
        }
        Ok([container_id, manifest_hash, key_epoch_id, key_epoch])
    }

    /// The targets of a document of `organization_id` that is linked to
    /// `links`, in canonical order, and their hash.
    ///
    /// # Errors
    ///
    /// As [`derive_document_kek_targets`], after the containers are read.
    pub(super) fn document_targets(
        &self,
        organization_id: JsValue<'t>,
        links: JsValue<'t>,
    ) -> KeyingResult<DocumentKekTargets<'t>> {
        // Every link is resolved before any target is read.
        let linked = items(links)?
            .into_iter()
            .map(|container_id| self.target(container_id, organization_id))
            .collect::<KeyingResult<Vec<_>>>()?;
        let targets = linked
            .into_iter()
            .map(|fields| ContainerKekTarget::of(fields, DOCUMENT_TARGET))
            .collect::<KeyingResult<Vec<_>>>()?;
        let targets = sort_targets(targets)?;
        Ok(DocumentKekTargets {
            document_key_target_hash: target_hash(&targets)?,
            targets,
        })
    }
}

/// What `deriveDocumentKekTargets` derives: the targets, in canonical order,
/// and the hash that names them.
#[derive(Debug, Clone, PartialEq)]
pub struct DocumentKekTargets<'t> {
    /// One target for each container the document is linked to.
    pub targets: Vec<ContainerKekTarget<'t>>,
    /// `computeDocumentContentKeyTargetHash` of the targets.
    pub document_key_target_hash: [u8; 32],
}

/// `deriveDocumentKekTargets`: the container keys a document's content key
/// is wrapped to. `evidence` is what `documentKekTargetEvidence` of
/// `@tearleads/crypto` writes.
///
/// # Errors
///
/// `duplicate_entry` for two manifests or two key states of one container;
/// for each link in order, `missing_dependency` without both a manifest and
/// a key state of its container, `object_mismatch` for a container of
/// another organization, `stale_predecessor` for a key state verified at
/// another manifest, and `key_epoch_reuse` for one at another key epoch;
/// then the refusal of the first target that is none, `duplicate_entry` for
/// a container linked twice, and the serializer's refusal of an id that is
/// not well-formed Unicode. A plain error of the TypeScript is
/// `invalid_shape` here, as its caller made it.
pub fn derive_document_kek_targets(evidence: JsValue<'_>) -> KeyingResult<DocumentKekTargets<'_>> {
    let derive = || {
        let evidence = evidence.as_record().ok_or_else(|| fault("is no object"))?;
        let containers = Containers::read(evidence)?;
        let [organization_id, links] = row_of(evidence.get("document"))
            .ok_or_else(|| fault("holds a document that is none"))?;
        containers.document_targets(organization_id, links)
    };
    derive().map_err(super::as_verification)
}
