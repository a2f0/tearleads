//! Which of its parent's key epochs a container is wrapped to:
//! `containerKekParent.ts` and `containerKekEpochBinding.ts` of
//! `@tearleads/crypto`.
//!
//! A child's key epoch pins one epoch of its parent. A write requires the
//! parent's current epoch. A read may meet a child pinned to an epoch its
//! parent has since left, and then resolves that epoch from the parent's
//! signed lineage, which is public: no secret of an ancestor is needed.

use super::epoch::{
    CONTAINER_KEK_MATERIAL_ID_PREFIX, ContainerKeyEpoch, PublicKeySource, commitment_digest,
    is_container_kek_material_id, key_epoch_hash,
};
use super::evidence::{
    Authorized, EpochHash, Evidence, ParentBinding, TextIndex, at, fault, listed,
};
use crate::encode_lower_hex;
use crate::keying::container::grants::js::{Operand, is_text};
use crate::keying::{
    Draft, JsArray, JsRecord, JsValue, KeyingResult, KeyingVerificationCode, refuse,
};

fn missing<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::MissingDependency, message)
}

fn reuse<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::KeyEpochReuse, message)
}

/// `assertContainerKeyEpochMatchesManifest`: the key epoch is the one the
/// container's current manifest is at, and its id commits to the public key
/// that manifest publishes.
pub(super) fn assert_epoch_matches_manifest<'t>(
    epoch: &ContainerKeyEpoch<'t>,
    current: JsRecord<'t>,
    public_key: PublicKeySource<'t, '_>,
) -> KeyingResult<()> {
    let epoch_id = current.get("containerKeyEpochId");
    if epoch_id.is_null() {
        return missing("container KEK state requires a container key epoch id");
    }
    let Some(epoch_text) = epoch_id.as_string() else {
        return Err(fault("holds a key epoch id that is no text"));
    };
    if !is_container_kek_material_id(epoch_text.as_str()) {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "container KEK state requires a material-committing container key epoch id",
        );
    }
    if epoch.id != epoch_text {
        return reuse("container KEK state does not match the current access manifest");
    }
    if !Operand::from(current.get("containerId")).is(epoch.container_id) {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "container key epoch belongs to the wrong container",
        );
    }
    let committed = !matches!(public_key, PublicKeySource::Value(key) if key.is_null()) && {
        let digest =
            commitment_digest(epoch.container_id.into(), Some(epoch.key_epoch), public_key)?;
        epoch_text
            .as_str()
            .strip_prefix(CONTAINER_KEK_MATERIAL_ID_PREFIX)
            .is_some_and(|committed| committed == encode_lower_hex(&digest))
    };
    if !committed {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "container KEK public key does not match its epoch commitment",
        );
    }
    Ok(())
}

/// `creationParentEpochId`: the parent key epoch a manifest's container was
/// at when the manifest's event cited its parent, or `null` for a root.
/// `creation` is what the manifest's event signed, and its `parentCitation`
/// the manifest of the parent it cites, as `@tearleads/crypto` found it by
/// its hash among the parent's verified manifests.
pub(super) fn creation_parent_epoch_id(creation: JsRecord<'_>) -> KeyingResult<Operand<'_>> {
    let parent_id = creation.get("parentContainerId");
    if parent_id.is_null() {
        return Ok(Operand::Null);
    }
    let hash = creation.get("parentManifestHash");
    let cited = creation
        .get("dependencyManifestHashes")
        .as_array()
        .is_some_and(|hashes| hashes.iter().any(|held| Operand::from(held).is(hash)));
    let parent = creation.get("parentCitation").as_record().filter(|parent| {
        let is = |key, value: JsValue<'_>| Operand::from(parent.get(key)).is(value);
        hash.is_truthy()
            && cited
            && is("manifestHash", hash)
            && parent.get("containerKeyEpochId").is_truthy()
            && is("containerId", parent_id)
            && is("organizationId", creation.get("organizationId"))
    });
    parent.map_or_else(
        || missing("container KEK creation requires its signed parent citation"),
        |parent| Ok(parent.get("containerKeyEpochId").into()),
    )
}

/// The epoch `pinned_epoch_id` names in the parent's signed lineage, as the
/// binding a child of that epoch holds.
///
/// The lineage crosses as `@tearleads/crypto` gathered it
/// (`containerKekLineageEvidence.ts`): whether following each manifest to
/// the one before it reached a first manifest, and the runs of consecutive
/// manifests of one container at one key epoch, from the first. A run is
/// where its two ids are among the lineage's distinct `ids`; the run that
/// begins the pinned epoch also holds what its first manifest's event
/// signed.
fn historical_binding<'t>(
    parent: JsRecord<'t>,
    pinned_epoch_id: Operand<'t>,
    lineage: JsValue<'t>,
) -> KeyingResult<ParentBinding<'t>> {
    let incomplete = || missing("historical parent KEK requires its complete verified lineage");
    // A cited binding names no manifest to walk from: only a verified state
    // can anchor a historical epoch.
    if !parent.get("anchored").is_truthy() {
        return missing("historical parent KEK requires its verified parent state");
    }
    let container_id = parent.get("containerId");
    let (ids, runs) = listed(lineage, "runs")?;
    let complete = lineage
        .as_record()
        .is_some_and(|lineage| lineage.get("complete").is_truthy());
    // The key epochs the lineage went through: each run that begins one, in
    // order. A run without a key, or at the epoch of the one before it,
    // begins none.
    let mut previous_id = Operand::Null;
    let mut began: Vec<(JsValue<'t>, Option<JsRecord<'t>>)> = Vec::new();
    let mut same_container = true;
    for run in runs.iter() {
        let mut fields = run.as_array().into_iter().flat_map(JsArray::iter);
        same_container &= Operand::from(at(&ids, fields.next())?).is(container_id);
        let id = at(&ids, fields.next())?;
        if id.is_truthy() && !previous_id.is(id) {
            began.push((id, fields.next().and_then(JsValue::as_record)));
            previous_id = id.into();
        }
    }
    if !complete || !same_container {
        return incomplete();
    }
    let epoch_ids: Vec<JsValue<'t>> = began.iter().map(|(id, _)| *id).collect();
    let reused = TextIndex::new(&epoch_ids).first_repeat();
    let mut pinned = None;
    for ((id, first), ordinal) in began.into_iter().zip(1_u32..) {
        if usize::try_from(ordinal - 1).ok() == reused {
            return reuse("parent lineage reuses a KEK epoch");
        }
        if pinned_epoch_id.is(id) {
            let Some(first) = first else {
                return Err(fault("holds no creation of the epoch a child is pinned to"));
            };
            let parent_epoch_id = creation_parent_epoch_id(first)?;
            let manifest_hash = first.get("manifestHash");
            let epoch = Draft::object([
                ("id", id.into()),
                ("containerId", container_id.into()),
                ("keyEpoch", ordinal.into()),
                ("accessManifestHash", manifest_hash.into()),
                ("createdByManifestHash", manifest_hash.into()),
                ("createdByEventHash", first.get("eventHash").into()),
                ("parentContainerKeyEpochId", parent_epoch_id.draft()),
            ]);
            pinned = Some((id, epoch));
        }
    }
    let at_head = previous_id.is(parent.get("containerKeyEpochId"));
    match pinned {
        Some((id, epoch)) if at_head => Ok(ParentBinding {
            container_id,
            container_key_epoch_id: id,
            key_epoch_hash: EpochHash::Resolved(encode_lower_hex(&key_epoch_hash(epoch)?)),
        }),
        _ => reuse("child KEK pin is absent from its parent's verified lineage"),
    }
}

/// `resolveContainerKekParentBinding`: the parent key epoch `epoch` is held
/// to. That is the epoch of the parent state the caller verified, unless the
/// caller allows a historical epoch, gave the parent's history, and the
/// child is pinned to another epoch than the parent is at.
pub(super) fn resolve_parent_binding<'t>(
    epoch: &ContainerKeyEpoch<'t>,
    evidence: &Evidence<'t, '_>,
) -> KeyingResult<Option<ParentBinding<'t>>> {
    let Some(cited) = ParentBinding::cited(evidence.parent)? else {
        return Ok(None);
    };
    let pinned_epoch_id = Operand::from(epoch.parent_container_key_epoch_id);
    let historical = evidence.allow_historical_parent_epoch && evidence.has_parent_history;
    match evidence.parent.as_record() {
        Some(parent) if historical && !pinned_epoch_id.is(cited.container_key_epoch_id) => {
            historical_binding(parent, pinned_epoch_id, evidence.parent_lineage).map(Some)
        }
        _ => Ok(Some(cited)),
    }
}

/// `assertContainerKeyEpochParentBinding`: a root's key epoch names no
/// parent epoch, and a child's names the epoch of its parent's key state.
pub(super) fn assert_parent_binding<'t>(
    epoch: &ContainerKeyEpoch<'t>,
    current: JsRecord<'t>,
    parent: Option<&ParentBinding<'t>>,
) -> KeyingResult<()> {
    let pinned = Operand::from(epoch.parent_container_key_epoch_id);
    let parent_container_id = current.get("parentContainerId");
    if !parent_container_id.is_truthy() {
        if epoch.parent_container_key_epoch_id.is_some() {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "root container key epoch must not name a parent key epoch",
            );
        }
        return Ok(());
    }
    let Some(parent) = parent else {
        return missing("container key epoch requires verified parent KEK state");
    };
    if !Operand::from(parent.container_id).is(parent_container_id) {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "container key epoch parent state is for the wrong container",
        );
    }
    if !pinned.is(parent.container_key_epoch_id) {
        return reuse("container key epoch parent edge points at the wrong parent key epoch");
    }
    Ok(())
}

/// `assertContainerKeyEpochManifestBinding`: the key epoch began at the
/// first signed manifest of its id, which names the parent epoch the key
/// epoch does. `authorized` holds the container's verified manifests at this
/// key epoch, and `hashes` their hashes.
pub(super) fn assert_manifest_binding<'t>(
    epoch: &ContainerKeyEpoch<'t>,
    authorized: &[Authorized<'t>],
    hashes: &TextIndex,
) -> KeyingResult<()> {
    let created_by = hashes
        .position(epoch.access_manifest_hash.into())
        .and(hashes.position(epoch.created_by_manifest_hash.into()))
        .and_then(|position| authorized.get(position));
    let Some(created_by) = created_by else {
        return missing("container key epoch requires verified creation manifest history");
    };
    let creation = created_by.creation()?;
    let event_type = creation.get("eventType");
    let created_at = created_by.epoch.as_number();
    let earlier = authorized.iter().any(|manifest| {
        manifest
            .epoch
            .as_number()
            .zip(created_at)
            .is_some_and(|(epoch, created_at)| epoch < created_at)
    });
    if is_text(event_type, "container.grant") || is_text(event_type, "container.recite") || earlier
    {
        return reuse("container key epoch creation must be its first signed manifest");
    }
    if !creation_parent_epoch_id(creation)?.is(epoch.parent_container_key_epoch_id) {
        return reuse("container key epoch parent does not match its signed creation citation");
    }
    if !Operand::from(creation.get("eventHash")).is(epoch.created_by_event_hash) {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "container key epoch created-by event hash does not match manifest",
        );
    }
    Ok(())
}
