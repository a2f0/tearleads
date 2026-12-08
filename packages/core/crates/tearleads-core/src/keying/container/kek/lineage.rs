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
    Authorized, EpochHash, Evidence, ParentBinding, TextIndex, count, fault, list,
};
use crate::encode_lower_hex;
use crate::keying::container::grants::js::{Operand, is_text};
use crate::keying::{Draft, JsRecord, JsValue, KeyingResult, KeyingVerificationCode, refuse};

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

/// The most key epochs a lineage counts: no container has more.
const MAX_LINEAGE_EPOCHS: usize = 1 << 24;

/// The epoch `pinned_epoch_id` names in the parent's signed lineage, as the
/// binding a child of that epoch holds.
///
/// The lineage crosses as its shape, which `@tearleads/crypto` gathered by
/// following each manifest to the one before it
/// (`containerKekLineageEvidence.ts`): whether that reached a first
/// manifest; the distinct `containerIds` of its manifests; `epochs`, the key
/// epochs it went through, in order, where a number counts consecutive
/// epochs the lineage was not at before, a list of one number is an epoch
/// it was at before, by when it first was, and `null` is manifests without
/// a key; `headEpochId`, the id of the last of them; and `pinned`, the
/// manifest that began the epoch the child is pinned to: its `position`
/// among the distinct epochs, its `containerKeyEpochId` and `manifestHash`,
/// and what its event signed.
fn historical_binding<'t>(
    parent: JsRecord<'t>,
    pinned_epoch_id: Operand<'t>,
    lineage: JsValue<'t>,
) -> KeyingResult<ParentBinding<'t>> {
    // A cited binding names no manifest to walk from: only a verified state
    // can anchor a historical epoch.
    if !parent.get("anchored").is_truthy() {
        return missing("historical parent KEK requires its verified parent state");
    }
    let container_id = parent.get("containerId");
    let epochs = list(lineage, "epochs")?;
    let shape = lineage.as_record();
    let field = |key| shape.map(|shape| shape.get(key));
    let same_container = list(lineage, "containerIds")?
        .iter()
        .all(|held| Operand::from(held).is(container_id));
    if !field("complete").is_some_and(JsValue::is_truthy) || !same_container {
        return missing("historical parent KEK requires its complete verified lineage");
    }
    // The epoch the child is pinned to, if the lineage was ever at it.
    let pinned = field("pinned")
        .and_then(JsValue::as_record)
        .filter(|pinned| pinned_epoch_id.is(pinned.get("containerKeyEpochId")));
    let pinned_position =
        pinned.and_then(|pinned| count(pinned.get("position"), MAX_LINEAGE_EPOCHS));
    // How many distinct key epochs the lineage has been at, and which one
    // it is at: an epoch is named by when it first was.
    let mut distinct = 0_usize;
    let mut latest: Option<usize> = None;
    let mut resolved = None;
    for epoch in epochs.iter() {
        if epoch.is_null() {
            continue;
        }
        if let Some(returned) = epoch.as_array() {
            let position = returned
                .iter()
                .next()
                .and_then(|position| count(position, distinct.saturating_sub(1)))
                .filter(|_| distinct > 0)
                .ok_or_else(|| fault("names a key epoch its lineage was not at"))?;
            if latest != Some(position) {
                return reuse("parent lineage reuses a KEK epoch");
            }
            continue;
        }
        let Some(fresh) = count(epoch, MAX_LINEAGE_EPOCHS).filter(|fresh| *fresh > 0) else {
            return Err(fault("holds a lineage that is none"));
        };
        let began = distinct..distinct.saturating_add(fresh);
        if let (Some(pinned), Some(position)) = (pinned, pinned_position)
            && began.contains(&position)
        {
            // Every epoch before it was new, so it is the one after them.
            let ordinal = u32::try_from(position.saturating_add(1)).unwrap_or(u32::MAX);
            let parent_epoch_id = creation_parent_epoch_id(pinned)?;
            let manifest_hash = pinned.get("manifestHash");
            let id = pinned.get("containerKeyEpochId");
            let epoch = Draft::object([
                ("id", id.into()),
                ("containerId", container_id.into()),
                ("keyEpoch", ordinal.into()),
                ("accessManifestHash", manifest_hash.into()),
                ("createdByManifestHash", manifest_hash.into()),
                ("createdByEventHash", pinned.get("eventHash").into()),
                ("parentContainerKeyEpochId", parent_epoch_id.draft()),
            ]);
            resolved = Some((id, epoch));
        }
        distinct = began.end;
        latest = distinct.checked_sub(1);
    }
    let head = match (latest, field("headEpochId")) {
        (Some(_), Some(head)) => Operand::from(head),
        _ => Operand::Null,
    };
    match resolved {
        Some((id, epoch)) if head.is(parent.get("containerKeyEpochId")) => Ok(ParentBinding {
            container_id,
            container_key_epoch_id: id,
            key_epoch_hash: EpochHash::Resolved(encode_lower_hex(&key_epoch_hash(epoch)?)),
        }),
        _ => reuse("child KEK pin is absent from its parent's verified lineage"),
    }
}

#[cfg(test)]
pub(crate) fn check_historical_lineage<'t>(
    parent: JsRecord<'t>,
    pinned_epoch_id: JsValue<'t>,
    lineage: JsValue<'t>,
) -> KeyingResult<()> {
    historical_binding(parent, pinned_epoch_id.into(), lineage).map(|_| ())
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
