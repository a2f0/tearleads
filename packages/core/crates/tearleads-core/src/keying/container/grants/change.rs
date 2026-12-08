//! What each event after a container's first does to its state: grants and
//! re-citations, which keep the container's key, and revocations, rekeys, and
//! moves, which rotate it.

use super::body::GrantBody;
use super::grant::{ContainerDirectGrant, groups_only, sort_grants, sort_unique, subject_key};
use super::js::{Operand, is_text};
use super::key::ContainerAccessKeyState;
use super::path::{require_container_path_current_parent, require_container_path_user_access};
use super::rotation::{MoveBody, RekeyBody, RevokeBody};
use super::state::Source;
use super::transition::{Previous, Transition};
use crate::keying::container::access::{
    ReferencedPrincipalHead, normalize_referenced_principal_head,
};
use crate::keying::device::head::ReferencedUserDeviceHead;
use crate::keying::enums::{AccessEventType, ContainerAccessLevel, ContainerGrantSubjectType};
use crate::keying::reader::SortKey;
use crate::keying::{
    JsRecord, JsString, JsType, JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error,
};

/// `MAX_CONTAINER_RECITATION_EPOCH`: the last epoch a container may be
/// re-cited at. It reserves half of the API's 1024 same-key write-history
/// budget for ordinary mutations, and does not reset when a container rekeys.
pub const MAX_CONTAINER_RECITATION_EPOCH: u32 = 512;

/// What an event decides of the state after it; the rest carries over.
#[derive(Debug, Clone)]
pub(super) struct Decided<'t> {
    pub(super) parent_container_id: Option<Source<'t, Option<JsString<'t>>>>,
    pub(super) parent_manifest_hash: Option<Source<'t, Option<&'t str>>>,
    pub(super) key: ContainerAccessKeyState<'t>,
    pub(super) direct_grants: Source<'t, Vec<ContainerDirectGrant<'t>>>,
    pub(super) referenced_principal_heads: Source<'t, Vec<ReferencedPrincipalHead<'t>>>,
    pub(super) referenced_user_device_heads: Source<'t, Vec<ReferencedUserDeviceHead<'t>>>,
}

fn key_epoch_reuse<T>(message: String) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::KeyEpochReuse, message)
}

/// The items of a list of the state before an event that `drop` does not
/// name. An item that is no object names nothing, and is kept for its reader
/// to refuse.
fn kept<'t>(
    list: JsValue<'t>,
    drop: impl Fn(JsRecord<'t>) -> bool,
) -> KeyingResult<Vec<JsValue<'t>>> {
    let Some(list) = list.as_array() else {
        return refuse_error("previous container state holds a list that is none");
    };
    Ok(list
        .iter()
        .filter(|item| !item.as_record().is_some_and(&drop))
        .collect())
}

/// `<a>:<b>` of a record's two properties, if both are strings.
fn raw_key(record: JsRecord<'_>, kind: &str, id: &str) -> Option<SortKey> {
    let (kind, id) = (record.get(kind).as_string()?, record.get(id).as_string()?);
    Some(SortKey::from(kind).then(":").then(id))
}

fn grants_without<'t>(
    list: JsValue<'t>,
    key: &SortKey,
) -> KeyingResult<Vec<ContainerDirectGrant<'t>>> {
    kept(list, |grant| {
        raw_key(grant, "subjectType", "subjectId").as_ref() == Some(key)
    })?
    .into_iter()
    .map(ContainerDirectGrant::normalize)
    .collect()
}

/// `normalizeContainerGrantPrincipalHeads` of the state's heads that are not
/// `key`'s, with `added` after them.
fn principal_heads_without<'t>(
    list: JsValue<'t>,
    key: Option<&SortKey>,
    added: Option<ReferencedPrincipalHead<'t>>,
) -> KeyingResult<Vec<ReferencedPrincipalHead<'t>>> {
    let mut heads = kept(list, |head| {
        key.is_some() && raw_key(head, "principalType", "principalId").as_ref() == key
    })?
    .into_iter()
    .map(normalize_referenced_principal_head)
    .collect::<KeyingResult<Vec<_>>>()?;
    heads.extend(added);
    let keys = heads.iter().map(|head| head.key().sort_key()).collect();
    let heads = sort_unique(
        heads,
        keys,
        "access manifest referencedPrincipalHeads contains a duplicate",
    )?;
    groups_only(heads)
}

/// `upsertReferencedUserDeviceHead`.
fn user_heads_with<'t>(
    list: JsValue<'t>,
    added: ReferencedUserDeviceHead<'t>,
) -> KeyingResult<Vec<ReferencedUserDeviceHead<'t>>> {
    let mut heads = kept(list, |head| {
        Operand::from(head.get("userId")).is(added.user_id)
    })?
    .into_iter()
    .map(ReferencedUserDeviceHead::normalize)
    .collect::<KeyingResult<Vec<_>>>()?;
    heads.push(added);
    let keys = heads
        .iter()
        .map(|head| SortKey::from(head.user_id))
        .collect();
    sort_unique(
        heads,
        keys,
        "referencedUserDeviceHeads contains a duplicate user",
    )
}

fn signer_access(
    input: &Transition<'_, '_>,
    label: &str,
    minimum: ContainerAccessLevel,
) -> KeyingResult<()> {
    require_container_path_user_access(
        input.previous_container_path.entries(),
        label,
        minimum,
        input.event.signer_user_id,
        input.principal_policies,
    )
}

/// Whether the key an event names is the one its container had.
fn same_key(previous: Previous<'_>, key: ContainerAccessKeyState<'_>) -> (bool, bool) {
    let state = previous.state;
    (
        Operand::from(key.container_key_epoch_id).is(state.get("containerKeyEpochId")),
        Operand::from(key.container_key_public_key).is(state.get("containerKeyPublicKey")),
    )
}

/// `deriveUnrotatedContainerManifestState`: a grant, or a re-citation if
/// `grant` is `None`. Both keep the container's key.
pub(super) fn unrotated<'t>(
    input: &Transition<'_, 't>,
    previous: Previous<'t>,
    key: ContainerAccessKeyState<'t>,
    grant: Option<&GrantBody<'t>>,
) -> KeyingResult<Decided<'t>> {
    let state = previous.state;
    let event_type = input.body.event_type().as_str();
    // `>=` as JavaScript compares a number: an epoch that is none is not past
    // the last, and the state's reader refuses it below.
    let exhausted = matches!(
        state.get("epoch").classify(),
        JsType::Number(epoch) if epoch >= f64::from(MAX_CONTAINER_RECITATION_EPOCH)
    );
    if grant.is_none() && exhausted {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "Container re-citation history budget is exhausted",
        );
    }
    signer_access(input, event_type, ContainerAccessLevel::Admin)?;
    if same_key(previous, key) != (true, true) {
        return key_epoch_reuse(format!(
            "{event_type} must keep the current container KEK epoch"
        ));
    }
    let (grants, principal_heads, user_heads) = (
        state.get("directGrants"),
        state.get("referencedPrincipalHeads"),
        state.get("referencedUserDeviceHeads"),
    );
    let Some(body) = grant else {
        return Ok(Decided {
            parent_container_id: None,
            parent_manifest_hash: None,
            key,
            direct_grants: Source::Raw(grants),
            referenced_principal_heads: Source::Raw(principal_heads),
            referenced_user_device_heads: Source::Raw(user_heads),
        });
    };
    let mut direct_grants = grants_without(grants, &body.grant.key())?;
    direct_grants.push(body.grant);
    Ok(Decided {
        parent_container_id: None,
        parent_manifest_hash: None,
        key,
        direct_grants: Source::Ready(sort_grants(direct_grants)?),
        referenced_principal_heads: match body.referenced_principal_head {
            Some(head) => Source::Ready(principal_heads_without(
                principal_heads,
                Some(&head.key().sort_key()),
                Some(head),
            )?),
            None => Source::Raw(principal_heads),
        },
        referenced_user_device_heads: match body.referenced_user_device_head {
            Some(head) => Source::Ready(user_heads_with(user_heads, head)?),
            None => Source::Raw(user_heads),
        },
    })
}

/// `rotationParentCitation`: the parent manifest a rotation cites, which a
/// child's rotation must cite and sign over, and a root's must not.
fn rotation_parent_citation<'t>(
    input: &Transition<'_, 't>,
    previous: Previous<'t>,
    parent_manifest_hash: Option<&'t str>,
) -> KeyingResult<Option<&'t str>> {
    let state = previous.state;
    let parent_id = state.get("parentContainerId");
    if parent_id.is_null() {
        if parent_manifest_hash.is_some() {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "root rotation must not cite a parent",
            );
        }
        return Ok(None);
    }
    let path = input.previous_container_path.entries();
    let ancestors = path.split_last().map_or(path, |(_, ancestors)| ancestors);
    require_container_path_current_parent(
        ancestors,
        state.get("organizationId"),
        parent_id.into(),
        parent_manifest_hash.into(),
        input.body.event_type().as_str(),
    )?;
    let Some(dependencies) = input.event.dependency_manifest_hashes.as_array() else {
        return refuse_error("event evidence holds no dependency manifest hashes");
    };
    let signed = parent_manifest_hash.is_some_and(|cited| {
        dependencies
            .iter()
            .any(|dependency| is_text(dependency, cited))
    });
    if !signed {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "container rotation requires its signed parent citation",
        );
    }
    Ok(parent_manifest_hash)
}

/// `deriveContainerRevokeManifestState`.
pub(super) fn revoke<'t>(
    input: &Transition<'_, 't>,
    previous: Previous<'t>,
    body: &RevokeBody<'t>,
) -> KeyingResult<Decided<'t>> {
    let state = previous.state;
    let event_type = AccessEventType::ContainerRevoke.as_str();
    signer_access(input, event_type, ContainerAccessLevel::Admin)?;
    if body.key.container_key_epoch_id.is_none() || same_key(previous, body.key) != (false, false) {
        return key_epoch_reuse(format!(
            "{event_type} must create a new container KEK epoch"
        ));
    }
    let parent_manifest_hash =
        rotation_parent_citation(input, previous, body.parent_manifest_hash)?;
    let revoked = subject_key(body.subject_type.as_str(), body.subject_id);
    let direct_grants = sort_grants(grants_without(state.get("directGrants"), &revoked)?)?;
    let group = (body.subject_type == ContainerGrantSubjectType::Group).then_some(&revoked);
    Ok(Decided {
        parent_container_id: None,
        parent_manifest_hash: Some(Source::Ready(parent_manifest_hash)),
        key: body.key,
        direct_grants: Source::Ready(direct_grants),
        referenced_principal_heads: Source::Ready(principal_heads_without(
            state.get("referencedPrincipalHeads"),
            group,
            None,
        )?),
        referenced_user_device_heads: Source::Ready(body.referenced_user_device_heads.clone()),
    })
}

/// `deriveContainerRekeyManifestState`.
pub(super) fn rekey<'t>(
    input: &Transition<'_, 't>,
    previous: Previous<'t>,
    body: &RekeyBody<'t>,
) -> KeyingResult<Decided<'t>> {
    let event_type = AccessEventType::ContainerRekey.as_str();
    signer_access(input, event_type, ContainerAccessLevel::Write)?;
    if same_key(previous, body.key()) != (false, false) {
        return key_epoch_reuse(format!(
            "{event_type} must create a new container KEK epoch"
        ));
    }
    Ok(Decided {
        parent_container_id: None,
        parent_manifest_hash: Some(Source::Ready(rotation_parent_citation(
            input,
            previous,
            body.parent_manifest_hash,
        )?)),
        key: body.key(),
        direct_grants: Source::Raw(previous.state.get("directGrants")),
        referenced_principal_heads: Source::Ready(body.referenced_principal_heads.clone()),
        referenced_user_device_heads: Source::Ready(body.referenced_user_device_heads.clone()),
    })
}

/// `deriveContainerMoveManifestState`. A move changes what a container
/// inherits and commits rotation artifacts, so it must advance both the
/// container's key epoch and its wrapping key.
pub(super) fn moved<'t>(
    input: &Transition<'_, 't>,
    previous: Previous<'t>,
    body: &MoveBody<'t>,
) -> KeyingResult<Decided<'t>> {
    let state = previous.state;
    if state.get("parentContainerId").is_null() || !state.get("systemSlot").is_null() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "root and system containers cannot move",
        );
    }
    signer_access(input, "container.move source", ContainerAccessLevel::Admin)?;
    let destination = input.destination_parent_container_path.entries();
    let label = "container.move destination";
    require_container_path_current_parent(
        destination,
        input.event.organization_id,
        body.parent_container_id.into(),
        body.parent_manifest_hash.into(),
        label,
    )?;
    require_container_path_user_access(
        destination,
        label,
        ContainerAccessLevel::Write,
        input.event.signer_user_id,
        input.principal_policies,
    )?;
    let moved = state.get("containerId");
    if destination
        .iter()
        .any(|manifest| Operand::from(manifest.container_id).is(moved))
    {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "container.move destination parent cannot be the moved container or its descendant",
        );
    }
    if same_key(previous, body.key) != (false, false) {
        return key_epoch_reuse(
            "container.move must rotate its KEK epoch and wrapping key".to_owned(),
        );
    }
    Ok(Decided {
        parent_container_id: Some(Source::Ready(body.parent_container_id)),
        parent_manifest_hash: Some(Source::Ready(body.parent_manifest_hash)),
        key: body.key,
        direct_grants: Source::Raw(state.get("directGrants")),
        referenced_principal_heads: Source::Raw(state.get("referencedPrincipalHeads")),
        referenced_user_device_heads: Source::Ready(body.referenced_user_device_heads.clone()),
    })
}
