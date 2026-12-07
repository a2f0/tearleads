//! `verifyContainerKekState` of `@tearleads/crypto`: a container's key
//! epoch and its wraps are the ones its verified manifests call for.

use super::epoch::ContainerKeyEpoch;
use super::evidence::{Evidence, Manifest, ManifestIndex};
use super::lineage::{
    assert_epoch_matches_manifest, assert_manifest_binding, assert_parent_binding,
    resolve_parent_binding,
};
use super::recipients::{ContainerKekRecipientTarget, derive_targets, target_hash};
use super::user_key::user_recipient_keys;
use super::wraps::{
    ContainerKeyWrap, assert_wrap_justified, assert_wraps_match_targets, normalize_wraps,
};
use super::{as_verification, evidence::fault};
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, refuse};

/// What `verifyContainerKekState` is handed.
#[derive(Debug, Clone, Copy)]
pub struct ContainerKekStateInput<'t, 'k> {
    /// The key epoch, as the container's server holds it.
    pub key_epoch: JsValue<'t>,
    /// The wraps of that epoch's key, as a list.
    pub wraps: JsValue<'t>,
    /// The key of each user the caller resolved, as a list, or `undefined`.
    pub user_recipient_keys: JsValue<'t>,
    /// What `containerKekStateEvidence` of `@tearleads/crypto` writes of the
    /// verified values the caller holds: the container's current manifest
    /// and its history, the parent's key state and signed lineage, and
    /// whether a child may be pinned to an epoch its parent has left.
    pub evidence: JsValue<'t>,
    /// The public key the current manifest publishes, where it is text and
    /// crossed beside the evidence: it is 2 KiB, and the evidence then
    /// holds none.
    pub container_key_public_key: Option<&'k str>,
}

/// A container's key state, verified.
#[derive(Debug, Clone)]
pub struct VerifiedContainerKekState<'t> {
    /// The key epoch.
    pub key_epoch: ContainerKeyEpoch<'t>,
    /// `computeContainerKeyEpochHash` of it.
    pub key_epoch_hash: [u8; 32],
    /// `computeContainerKekRecipientTargetHash` of `recipient_targets`.
    pub key_target_hash: [u8; 32],
    /// Who the key is wrapped to, in the canonical order of their keys.
    pub recipient_targets: Vec<ContainerKekRecipientTarget<'t>>,
    /// The wraps, in the canonical order of their keys.
    pub wraps: Vec<ContainerKeyWrap<'t>>,
}

/// `buildAuthorizedContainerManifestMap`: the container's verified
/// manifests that are at `epoch`, the current one last.
fn authorized_manifests<'t>(
    epoch: &ContainerKeyEpoch<'t>,
    evidence: &Evidence<'t, '_>,
) -> (Vec<Manifest<'t>>, bool) {
    let container_id = evidence.current.get("containerId");
    let mut authorized = Vec::new();
    for manifest in evidence.history.iter().chain([&evidence.current]) {
        if !manifest.is("containerId", container_id) {
            return (authorized, true);
        }
        if manifest.is("containerKeyEpochId", epoch.id) {
            authorized.push(*manifest);
        }
    }
    (authorized, false)
}

fn verify<'t>(
    input: &ContainerKekStateInput<'t, '_>,
) -> KeyingResult<VerifiedContainerKekState<'t>> {
    let key_epoch = ContainerKeyEpoch::normalize(input.key_epoch)?;
    let evidence = Evidence::read(input.evidence, input.container_key_public_key)?;
    assert_epoch_matches_manifest(&key_epoch, evidence.current, evidence.public_key)?;
    let parent = resolve_parent_binding(&key_epoch, &evidence)?;
    let parent = parent.as_ref();
    assert_parent_binding(&key_epoch, evidence.current, parent)?;

    // A manifest that repeats an earlier one is met before a manifest of
    // another container that follows it.
    let (authorized, wrong_container) = authorized_manifests(&key_epoch, &evidence);
    let index = ManifestIndex::new(&authorized);
    if index.first_repeat().is_some() {
        return refuse(
            KeyingVerificationCode::DuplicateEntry,
            "container KEK history contains a duplicate manifest",
        );
    }
    if wrong_container {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "container KEK history contains the wrong container",
        );
    }
    assert_manifest_binding(&key_epoch, &index, &authorized, &evidence)?;

    let user_keys = user_recipient_keys(input.user_recipient_keys)?;
    let recipient_targets = derive_targets(evidence.current, parent, &user_keys)?;
    let Some(wraps) = input.wraps.as_array() else {
        return Err(fault("is beside wraps that are no list"));
    };
    let wraps = normalize_wraps(wraps.iter())?;
    // The recipients of each manifest a wrap was made at, derived once. The
    // current manifest is the last of those at this key epoch.
    let mut derived: Vec<Option<Vec<ContainerKekRecipientTarget<'t>>>> =
        authorized.iter().map(|_| None).collect();
    let current = authorized.len().saturating_sub(1);
    for wrap in &wraps {
        if wrap.container_key_epoch_id != key_epoch.id {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "container key wrap belongs to the wrong key epoch",
            );
        }
        let made_at = index
            .position(wrap.wrap_manifest_hash.into())
            .and_then(|position| {
                Some((
                    position,
                    authorized.get(position)?,
                    derived.get_mut(position)?,
                ))
            });
        let Some((position, manifest, targets)) = made_at else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "container key wrap manifest is not in verified history",
            );
        };
        if position == current {
            assert_wrap_justified(wrap, &recipient_targets)?;
            continue;
        }
        if targets.is_none() {
            *targets = Some(derive_targets(*manifest, parent, &user_keys)?);
        }
        assert_wrap_justified(wrap, targets.as_deref().unwrap_or_default())?;
    }
    assert_wraps_match_targets(&wraps, &recipient_targets)?;

    Ok(VerifiedContainerKekState {
        key_epoch_hash: key_epoch.hash()?,
        key_target_hash: target_hash(&recipient_targets)?,
        key_epoch,
        recipient_targets,
        wraps,
    })
}

/// `verifyContainerKekState`: the key epoch is the one the container's
/// current manifest is at and commits to the key that manifest publishes; it
/// began at the first signed manifest of its id; it is wrapped to the parent
/// epoch its creation cites; and its wraps are exactly the ones the
/// container's recipients call for, each justified by the manifest it was
/// made at.
///
/// # Errors
///
/// The refusal the TypeScript verifier gives, in its order. A plain error
/// of the TypeScript is `invalid_shape` here, as its caller made it.
pub fn verify_container_kek_state<'t>(
    input: &ContainerKekStateInput<'t, '_>,
) -> KeyingResult<VerifiedContainerKekState<'t>> {
    verify(input).map_err(as_verification)
}
