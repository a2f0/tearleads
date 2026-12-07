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
    EpochHash, Evidence, Manifest, ManifestIndex, ParentBinding, TextIndex, fault,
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
    current: Manifest<'t>,
    public_key: PublicKeySource<'t, '_>,
) -> KeyingResult<()> {
    let epoch_id = current.container_key_epoch_id();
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
    if !current.is("containerId", epoch.container_id) {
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
/// `parents` holds the parent's verified manifests.
pub(super) fn creation_parent_epoch_id<'t>(
    manifest: Manifest<'t>,
    parents: &ManifestIndex<'_, 't>,
) -> KeyingResult<Operand<'t>> {
    let parent_id = manifest.get("parentContainerId");
    if parent_id.is_null() {
        return Ok(Operand::Null);
    }
    let hash = manifest.get("parentManifestHash");
    let cited = manifest
        .get("dependencyManifestHashes")
        .as_array()
        .is_some_and(|hashes| hashes.iter().any(|held| Operand::from(held).is(hash)));
    let parent = parents.get(hash.into()).filter(|parent| {
        hash.is_truthy()
            && cited
            && parent.container_key_epoch_id().is_truthy()
            && parent.is("containerId", parent_id)
            && parent.is("organizationId", manifest.get("organizationId"))
    });
    parent.map_or_else(
        || missing("container KEK creation requires its signed parent citation"),
        |parent| Ok(parent.container_key_epoch_id().into()),
    )
}

/// The parent's manifests from its first to the one `parent` is at.
fn parent_lineage<'t>(
    head: JsValue<'t>,
    container_id: JsValue<'t>,
    parents: &ManifestIndex<'_, 't>,
    count: usize,
) -> KeyingResult<Vec<Manifest<'t>>> {
    let incomplete = || missing("historical parent KEK requires its complete verified lineage");
    let mut lineage = Vec::new();
    let mut seen = vec![false; count];
    let mut hash = head;
    while !hash.is_null() {
        let Some(position) = parents.position(hash.into()) else {
            return incomplete();
        };
        let fresh = seen
            .get_mut(position)
            .is_some_and(|seen| !core::mem::replace(seen, true));
        match parents.get(hash.into()) {
            Some(manifest) if fresh && manifest.is("containerId", container_id) => {
                lineage.push(manifest);
                hash = manifest.get("previousManifestHash");
            }
            _ => return incomplete(),
        }
    }
    lineage.reverse();
    Ok(lineage)
}

/// The epoch `pinned_epoch_id` names in the parent's signed lineage, as the
/// binding a child of that epoch holds.
fn historical_binding<'t>(
    parent: JsRecord<'t>,
    pinned_epoch_id: Operand<'t>,
    evidence: &Evidence<'t, '_>,
) -> KeyingResult<ParentBinding<'t>> {
    let field = |key| parent.get(key);
    // A cited binding names no manifest to walk from: only a verified state
    // can anchor a historical epoch.
    if !field("anchored").is_truthy() {
        return missing("historical parent KEK requires its verified parent state");
    }
    let container_id = field("containerId");
    let parents = ManifestIndex::new(&evidence.parent_history);
    let lineage = parent_lineage(
        field("accessManifestHash"),
        container_id,
        &parents,
        evidence.parent_history.len(),
    )?;
    // The key epochs the lineage went through: each manifest that begins
    // one, in order. A manifest without a key, or at the epoch of the one
    // before it, begins none.
    let mut previous_id = Operand::Null;
    let mut began: Vec<Manifest<'t>> = Vec::new();
    for manifest in lineage {
        let id = manifest.container_key_epoch_id();
        if id.is_truthy() && !previous_id.is(id) {
            began.push(manifest);
            previous_id = id.into();
        }
    }
    let ids: Vec<JsValue<'t>> = began
        .iter()
        .map(|manifest| manifest.container_key_epoch_id())
        .collect();
    let reused = TextIndex::new(&ids).first_repeat();
    let mut pinned = None;
    for (manifest, ordinal) in began.into_iter().zip(1_u32..) {
        let id = manifest.container_key_epoch_id();
        if usize::try_from(ordinal - 1).ok() == reused {
            return reuse("parent lineage reuses a KEK epoch");
        }
        if pinned_epoch_id.is(id) {
            let parent_epoch_id = creation_parent_epoch_id(manifest, &parents)?;
            let epoch = Draft::object([
                ("id", id.into()),
                ("containerId", container_id.into()),
                ("keyEpoch", ordinal.into()),
                ("accessManifestHash", manifest.hash().into()),
                ("createdByManifestHash", manifest.hash().into()),
                ("createdByEventHash", manifest.get("eventHash").into()),
                ("parentContainerKeyEpochId", parent_epoch_id.draft()),
            ]);
            pinned = Some((id, epoch));
        }
    }
    let at_head = previous_id.is(field("containerKeyEpochId"));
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
/// caller allows a historical epoch, gave the parent's lineage, and the
/// child is pinned to another epoch than the parent is at.
pub(super) fn resolve_parent_binding<'t>(
    epoch: &ContainerKeyEpoch<'t>,
    evidence: &Evidence<'t, '_>,
) -> KeyingResult<Option<ParentBinding<'t>>> {
    if !evidence.parent.is_truthy() {
        return Ok(None);
    }
    let Some(parent) = evidence.parent.as_record() else {
        return Err(fault("holds a parent key state that is none"));
    };
    let field = |key| parent.get(key);
    let pinned_epoch_id = Operand::from(epoch.parent_container_key_epoch_id);
    let historical = evidence.allow_historical_parent_epoch && evidence.has_parent_history;
    if pinned_epoch_id.is(field("containerKeyEpochId")) || !historical {
        return Ok(Some(ParentBinding {
            container_id: field("containerId"),
            container_key_epoch_id: field("containerKeyEpochId"),
            key_epoch_hash: EpochHash::Cited(field("keyEpochHash")),
        }));
    }
    historical_binding(parent, pinned_epoch_id, evidence).map(Some)
}

/// `assertContainerKeyEpochParentBinding`: a root's key epoch names no
/// parent epoch, and a child's names the epoch of its parent's key state.
pub(super) fn assert_parent_binding<'t>(
    epoch: &ContainerKeyEpoch<'t>,
    current: Manifest<'t>,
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
/// key epoch.
pub(super) fn assert_manifest_binding<'t>(
    epoch: &ContainerKeyEpoch<'t>,
    authorized: &ManifestIndex<'_, 't>,
    authorized_manifests: &[Manifest<'t>],
    evidence: &Evidence<'t, '_>,
) -> KeyingResult<()> {
    let (Some(_), Some(created_by)) = (
        authorized.get(epoch.access_manifest_hash.into()),
        authorized.get(epoch.created_by_manifest_hash.into()),
    ) else {
        return missing("container key epoch requires verified creation manifest history");
    };
    let event_type = created_by.get("eventType");
    let created_at = created_by.get("epoch").as_number();
    let earlier = authorized_manifests.iter().any(|manifest| {
        manifest
            .get("epoch")
            .as_number()
            .zip(created_at)
            .is_some_and(|(epoch, created_at)| epoch < created_at)
    });
    if is_text(event_type, "container.grant") || is_text(event_type, "container.recite") || earlier
    {
        return reuse("container key epoch creation must be its first signed manifest");
    }
    let parents = ManifestIndex::new(&evidence.parent_history);
    let signed_parent_epoch_id = creation_parent_epoch_id(created_by, &parents)?;
    if !signed_parent_epoch_id.is(epoch.parent_container_key_epoch_id) {
        return reuse("container key epoch parent does not match its signed creation citation");
    }
    if !created_by.is("eventHash", epoch.created_by_event_hash) {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "container key epoch created-by event hash does not match manifest",
        );
    }
    Ok(())
}
