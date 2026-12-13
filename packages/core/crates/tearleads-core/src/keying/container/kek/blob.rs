//! The container keys a blob's content key is wrapped to, and the manifest
//! that names who may read the blob: `blobKeyTargets.ts` and
//! `blobAccessManifest.ts` of `@tearleads/crypto`.
//!
//! A blob is readable through each document it is bound to, so its content
//! key is wrapped to every container key any of those documents' is.
//!
//! [`derive_blob_kek_targets`] reads the verified values it is handed as
//! evidence `contentKeyTargetEvidence.ts` writes: the object
//! [`derive_document_kek_targets`](super::derive_document_kek_targets)
//! reads, without its `document`, and with
//!
//! - `blobId`: the blob;
//! - `bindings`: of each active attachment binding three lists. What its
//!   projection says and what its body says, each as the binding, the blob,
//!   the document, the slot, and the document's manifest hash; and what its
//!   event signed: its object kind, event type, object, organization, and
//!   the manifests it depends on;
//! - `documentManifests`: of each verified link set its document,
//!   organization, hash, and `linkedContainerIds`.

use super::blob_manifest::{BlobAccessManifest, ManifestParts, TargetHash, Texts};
use super::evidence::fault;
use super::targets::{ContainerKekTarget, Containers, Rows, items, row_of};
use crate::canonical::KeyingHashDomain;
use crate::keying::container::grants::js::{Operand, is_text};
use crate::keying::container::grants::sort_unique;
use crate::keying::document::access::require_event_dependency;
use crate::keying::reader::{Field, SortKey, assert_exact_keys, string_value};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
};

const BLOB_TARGET: &str = "blob content-key target";
const BLOB_TARGETS: &str = "blob content-key targets contains a duplicate";

/// One container key a blob's content key is wrapped to, through one
/// binding of the blob to a document.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BlobContentKeyTarget<'t> {
    /// The container key.
    pub target: ContainerKekTarget<'t>,
    /// The binding the blob is readable through.
    pub binding_id: JsString<'t>,
    /// The document that binding attaches the blob to.
    pub document_id: JsString<'t>,
}

impl<'t> BlobContentKeyTarget<'t> {
    /// `target` as a blob's, through the binding and document the two
    /// values hold.
    fn bound(
        target: ContainerKekTarget<'t>,
        binding_id: JsValue<'t>,
        document_id: JsValue<'t>,
    ) -> KeyingResult<Self> {
        let field = |key| Field {
            label: BLOB_TARGET,
            key,
        };
        Ok(Self {
            target,
            binding_id: string_value(binding_id, field("bindingId"))?,
            document_id: string_value(document_id, field("documentId"))?,
        })
    }

    /// `normalizeBlobContentKeyTarget`: the target `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a target requires,
    /// in the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "bindingId",
                "containerId",
                "containerKeyEpoch",
                "containerKeyEpochId",
                "containerManifestHash",
                "documentId",
            ],
            BLOB_TARGET,
        )?;
        Self::bound(
            ContainerKekTarget::of(ContainerKekTarget::fields(record), BLOB_TARGET)?,
            record.get("bindingId"),
            record.get("documentId"),
        )
    }

    /// `blobContentKeyTargetKey`: what a list holds one target of.
    #[must_use]
    pub fn key(&self) -> SortKey {
        SortKey::from(self.binding_id)
            .then(":")
            .then(self.document_id)
            .then(":")
            .then(self.target.container_id)
            .then(":")
            .then(self.target.container_key_epoch_id)
    }

    /// The target as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        let [container_id, manifest_hash, key_epoch_id, key_epoch] = self.target.entries();
        Draft::object([
            container_id,
            manifest_hash,
            key_epoch_id,
            key_epoch,
            ("bindingId", self.binding_id.into()),
            ("documentId", self.document_id.into()),
        ])
    }
}

/// The hash of targets that are in order, framed under
/// `tearleads.keying.blob-content-key-targets`.
fn target_hash(targets: &[BlobContentKeyTarget<'_>]) -> KeyingResult<[u8; 32]> {
    domain_hash(
        KeyingHashDomain::BlobContentKeyTargets,
        Draft::Array(targets.iter().map(BlobContentKeyTarget::draft).collect()),
    )
}

/// `computeBlobContentKeyTargetHash`: the hash a blob's content-key targets
/// are named by.
///
/// # Errors
///
/// A plain error for a value that is no list; the first refusal a target
/// gets, in the order of `targets`; `duplicate_entry` if two are one
/// binding's wrap to one container's key epoch; then the serializer's
/// refusal of an id that is not well-formed Unicode.
pub fn blob_content_key_target_hash(targets: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let targets = items(targets)?
        .into_iter()
        .map(BlobContentKeyTarget::normalize)
        .collect::<KeyingResult<Vec<_>>>()?;
    target_hash(&sort_targets(targets)?)
}

/// Blob content-key targets in the canonical order of their keys.
fn sort_targets(
    targets: Vec<BlobContentKeyTarget<'_>>,
) -> KeyingResult<Vec<BlobContentKeyTarget<'_>>> {
    let keys = targets.iter().map(BlobContentKeyTarget::key).collect();
    sort_unique(targets, keys, BLOB_TARGETS)
}

fn mismatch<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::ObjectMismatch, message)
}

fn missing<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::MissingDependency, message)
}

/// One active attachment binding, as its evidence holds it.
#[derive(Debug, Clone, Copy)]
struct Binding<'t> {
    id: JsString<'t>,
    /// The binding, the blob, the document, the slot, and the document's
    /// manifest hash, as the projection says them.
    projection: [JsValue<'t>; 5],
    /// The same five, as the body says them.
    body: [JsValue<'t>; 5],
    /// The event's object kind, event type, object, organization, and the
    /// manifests it depends on.
    event: [JsValue<'t>; 5],
}

impl<'t> Binding<'t> {
    fn read(value: JsValue<'t>) -> KeyingResult<Self> {
        let read = || {
            let [projection, body, event] = row_of(value)?;
            let projection: [JsValue<'t>; 5] = row_of(projection)?;
            let [id, ..] = projection;
            Some(Self {
                id: id.as_string()?,
                projection,
                body: row_of(body)?,
                event: row_of(event)?,
            })
        };
        read().ok_or_else(|| fault("holds a binding that is none"))
    }

    /// The checks `normalizeActiveAttachmentBindings` makes of one binding.
    fn check(&self, blob_id: JsValue<'t>) -> KeyingResult<()> {
        let [_, bound_blob, ..] = self.projection;
        if !Operand::from(bound_blob).is(blob_id) {
            return mismatch("blob KEK target derivation binding targets the wrong blob");
        }
        let same_body = self
            .body
            .iter()
            .zip(self.projection)
            .all(|(said, projected)| Operand::from(*said).is(projected));
        if !same_body {
            return mismatch("blob KEK target derivation binding body does not match projection");
        }
        let [object_kind, event_type, object_id, ..] = self.event;
        if !is_text(object_kind, "blob") {
            return mismatch("blob KEK target derivation binding event must target a blob");
        }
        if !is_text(event_type, "attachment.bind") || !Operand::from(object_id).is(blob_id) {
            return mismatch("blob KEK target derivation binding event does not match blob");
        }
        Ok(())
    }
}

/// `normalizeActiveAttachmentBindings`: the bindings in the canonical order
/// of their ids, each held to the blob.
fn active_bindings<'t>(
    bindings: JsValue<'t>,
    blob_id: JsValue<'t>,
) -> KeyingResult<Vec<Binding<'t>>> {
    let bindings = items(bindings)?;
    if bindings.is_empty() {
        return missing("blob KEK target derivation requires an active attachment binding");
    }
    let bindings = bindings
        .into_iter()
        .map(Binding::read)
        .collect::<KeyingResult<Vec<_>>>()?;
    // The TypeScript's sort keeps bindings of one id in the order given.
    let keys = bindings.iter().map(|binding| SortKey::from(binding.id));
    let mut order: Vec<(SortKey, usize)> = keys.zip(0..).collect();
    crate::canonical::sort_stable(&mut order);
    let mut previous: Option<&SortKey> = None;
    let mut sorted = Vec::with_capacity(bindings.len());
    for (key, index) in &order {
        let Some(binding) = bindings.get(*index) else {
            continue;
        };
        binding.check(blob_id)?;
        if previous == Some(key) {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "blob KEK target derivation contains a duplicate attachment binding",
            );
        }
        previous = Some(key);
        sorted.push(*binding);
    }
    Ok(sorted)
}

/// `requireDocumentManifestForBinding`: the verified link set of the
/// document `binding` attaches the blob to, as its organization, its hash,
/// and its links.
fn document_of<'t>(binding: &Binding<'t>, documents: &Rows<'t>) -> KeyingResult<[JsValue<'t>; 3]> {
    let [_, _, document_id, _, cited_manifest_hash] = binding.projection;
    let [_, _, _, event_organization, dependencies] = binding.event;
    let Some([_, organization_id, manifest_hash, links]) = documents.get(document_id) else {
        return missing("blob KEK target derivation is missing a binding document manifest");
    };
    if !Operand::from(organization_id).is(event_organization) {
        return mismatch(
            "blob KEK target derivation document manifest belongs to the wrong organization",
        );
    }
    require_event_dependency(
        dependencies,
        cited_manifest_hash,
        "blob KEK target derivation attachment binding",
    )?;
    Ok([organization_id, manifest_hash, links])
}

/// What `deriveBlobKekTargets` derives.
#[derive(Debug, Clone, PartialEq)]
pub struct BlobKekTargets<'t> {
    /// One target for each binding and each container its document is
    /// linked to, in canonical order.
    pub targets: Vec<BlobContentKeyTarget<'t>>,
    /// `computeBlobContentKeyTargetHash` of the targets.
    pub blob_key_target_hash: [u8; 32],
    /// The blob's access manifest: its organization, its bindings, the
    /// manifests of their documents, and the container manifests and key
    /// epochs of the targets, each list in canonical order.
    pub manifest: BlobAccessManifest<'t>,
    /// `computeBlobAccessManifestHash` of that manifest.
    pub blob_access_manifest_hash: [u8; 32],
}

/// The organization every document in `organizations` is of.
fn one_organization<'t>(organizations: &[JsValue<'t>]) -> KeyingResult<JsValue<'t>> {
    match organizations.split_first() {
        Some((first, rest))
            if first.is_truthy() && rest.iter().all(|other| Operand::from(*other).is(*first)) =>
        {
            Ok(*first)
        }
        _ => mismatch("blob KEK target derivation must stay within one organization"),
    }
}

fn derive(evidence: JsValue<'_>) -> KeyingResult<BlobKekTargets<'_>> {
    let evidence = evidence.as_record().ok_or_else(|| fault("is no object"))?;
    let blob_id = evidence.get("blobId");
    let bindings = active_bindings(evidence.get("bindings"), blob_id)?;
    let documents = Rows::read(
        evidence.get("documentManifests"),
        "blob KEK target derivation contains a duplicate document manifest",
    )?;
    // The containers are read where the first binding's targets are derived.
    let containers = Containers::read(evidence);
    let mut linked = Vec::new();
    let mut organizations = Vec::with_capacity(bindings.len());
    let mut document_manifest_hashes = Vec::with_capacity(bindings.len());
    for binding in &bindings {
        let [organization_id, manifest_hash, links] = document_of(binding, &documents)?;
        let [binding_id, _, document_id, ..] = binding.projection;
        let derived = containers
            .as_ref()
            .map_err(Clone::clone)
            .and_then(|containers| containers.document_targets(organization_id, links))
            .map_err(super::as_verification)?;
        linked.extend(
            derived
                .targets
                .into_iter()
                .map(|target| (target, binding_id, document_id)),
        );
        organizations.push(organization_id);
        document_manifest_hashes.push(manifest_hash.as_string());
    }
    let targets = linked
        .into_iter()
        .map(|(target, binding_id, document_id)| {
            BlobContentKeyTarget::bound(target, binding_id, document_id)
        })
        .collect::<KeyingResult<Vec<_>>>()?;
    let targets = sort_targets(targets)?;
    let organization_id = one_organization(&organizations)?;
    let blob_key_target_hash = target_hash(&targets)?;
    let manifest = BlobAccessManifest::of(ManifestParts {
        blob_id,
        organization_id,
        active_binding_ids: Texts::Held(bindings.iter().map(|binding| Some(binding.id)).collect()),
        document_manifest_hashes: Texts::held_set(document_manifest_hashes),
        linked_container_manifest_hashes: Texts::held_set(
            targets
                .iter()
                .map(|target| Some(target.target.container_manifest_hash.into()))
                .collect(),
        ),
        linked_container_key_epoch_ids: Texts::held_set(
            targets
                .iter()
                .map(|target| Some(target.target.container_key_epoch_id))
                .collect(),
        ),
        blob_key_target_hash: TargetHash::Computed(blob_key_target_hash),
    })?;
    Ok(BlobKekTargets {
        blob_access_manifest_hash: manifest.hash()?,
        targets,
        blob_key_target_hash,
        manifest,
    })
}

/// `deriveBlobKekTargets`: the container keys a blob's content key is
/// wrapped to, and the blob's access manifest. `evidence` is what
/// `blobKekTargetEvidence` of `@tearleads/crypto` writes.
///
/// # Errors
///
/// `missing_dependency` for a blob with no binding; for each binding in the
/// canonical order of their ids, `object_mismatch` for one of another blob,
/// one whose body is not its projection, or one whose event is not a bind
/// of the blob, and `duplicate_entry` for a binding given twice;
/// `duplicate_entry` for two manifests of one document; then for each
/// binding, `missing_dependency` without its document's manifest or for an
/// event that does not cite the manifest the binding names,
/// `object_mismatch` for a document of another organization than the event,
/// and what [`derive_document_kek_targets`](super::derive_document_kek_targets)
/// refuses of its document; then the refusal of the first target that is
/// none, `duplicate_entry` for a target given twice, `object_mismatch` for
/// documents of more than one organization, and what
/// [`blob_access_manifest_hash`](super::blob_access_manifest_hash) refuses
/// of the manifest. A plain error of the TypeScript is `invalid_shape`
/// here, as its caller made it.
pub fn derive_blob_kek_targets(evidence: JsValue<'_>) -> KeyingResult<BlobKekTargets<'_>> {
    derive(evidence).map_err(super::as_verification)
}
