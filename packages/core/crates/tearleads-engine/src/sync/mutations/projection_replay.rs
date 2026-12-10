//! Full deterministic container access-manifest state transition replay
//! matching `packages/core/crates/tearleads-core/src/keying/container/grants/change.rs`.
//!
//! Given a verified predecessor state (or genesis `container.create`) and an
//! ML-DSA-87 verified `(event, body)`, reconstructs the exact expected
//! `ContainerAccessManifestState` and `containerKeyEpoch` so a dishonest server
//! can never inject or tamper with `directGrants`, `parentContainerId`,
//! `containerKeyPublicKey`, `referencedPrincipalHeads`, or `referencedUserDeviceHeads`.

use serde_json::{Value, json};

use super::super::SyncError;
use super::ack_verify::req_str;
use super::author::derive_container_manifest_from_state;
use super::plan_helpers::sort_grants_and_heads;

/// Verified state facts produced by full-chain container manifest replay.
pub(super) struct ReplayedContainerFacts {
    pub(super) container_id: String,
    pub(super) organization_id: String,
    pub(super) parent_id: Option<String>,
    pub(super) manifest_hash: String,
    pub(super) state: Value,
    pub(super) key_epoch: u32,
}

/// Replays a genesis `container.create` event from its signed `event` + `body`
/// and verifies that the derived `(state, manifest, manifestHash)` matches the
/// served bundle byte-for-byte.
pub(super) fn replay_container_create(
    raw_event: &Value,
    raw_body: &Value,
    raw_manifest: &Value,
    claimed_hash: &str,
    claimed_state: &Value,
    event_hash: &str,
) -> Result<ReplayedContainerFacts, SyncError> {
    if !raw_event
        .get("previousManifestHash")
        .is_none_or(Value::is_null)
    {
        return Err(SyncError::Crypto(
            "container.create event must not carry previousManifestHash".to_owned(),
        ));
    }
    let container_id = req_str(raw_event, "objectId", "container.create event")?;
    let organization_id = req_str(raw_event, "organizationId", "container.create event")?;
    let parent_id = raw_body.get("parentContainerId").and_then(Value::as_str);
    let parent_mh = raw_body.get("parentManifestHash").and_then(Value::as_str);
    if parent_id.is_some() != parent_mh.is_some() {
        return Err(SyncError::Crypto(
            "container.create parentContainerId/parentManifestHash mismatch".to_owned(),
        ));
    }
    let grants = array_field(raw_body, "directGrants")?;
    let principal_heads = array_field(raw_body, "referencedPrincipalHeads")?;
    let user_heads = array_field(raw_body, "referencedUserDeviceHeads")?;
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(grants, principal_heads, user_heads);
    let expected_state = json!({
        "version": 1,
        "containerId": container_id,
        "organizationId": organization_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": event_hash,
        "parentContainerId": parent_id,
        "parentManifestHash": parent_mh,
        "metadataDocumentId": req_str(raw_body, "metadataDocumentId", "container.create body")?,
        "systemSlot": raw_body.get("systemSlot").cloned().unwrap_or(Value::Null),
        "containerKeyEpochId": req_str(raw_body, "containerKeyEpochId", "container.create body")?,
        "containerKeyPublicKey": req_str(raw_body, "containerKeyPublicKey", "container.create body")?,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": referenced_principal_heads,
        "referencedUserDeviceHeads": referenced_user_device_heads,
    });
    assert_derived_matches(
        &expected_state,
        raw_manifest,
        claimed_hash,
        claimed_state,
        1,
    )
}

/// Replays a non-genesis container event (`grant`, `rekey`, `revoke`, `move`,
/// `recite`) from its verified predecessor `prev` and signed `body`, asserting
/// exact state, manifest, and manifestHash equality.
pub(super) fn replay_container_transition(
    prev: &ReplayedContainerFacts,
    raw_event: &Value,
    raw_body: &Value,
    raw_manifest: &Value,
    claimed_hash: &str,
    claimed_state: &Value,
    event_hash: &str,
) -> Result<ReplayedContainerFacts, SyncError> {
    let container_id = req_str(raw_event, "objectId", "container event")?;
    let organization_id = req_str(raw_event, "organizationId", "container event")?;
    if container_id != prev.container_id || organization_id != prev.organization_id {
        return Err(SyncError::Crypto(format!(
            "container {container_id} transition disagrees with predecessor identity"
        )));
    }
    let prev_epoch = prev
        .state
        .get("epoch")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Protocol("predecessor state missing epoch".to_owned()))?;
    let next_epoch = prev_epoch
        .checked_add(1)
        .ok_or_else(|| SyncError::Protocol("container manifest epoch overflow".to_owned()))?;
    let prev_kek_id = req_str(&prev.state, "containerKeyEpochId", "predecessor state")?;
    let prev_kek_pk = req_str(&prev.state, "containerKeyPublicKey", "predecessor state")?;
    let event_type = req_str(raw_body, "eventType", "container event body")?;

    let (next_state, next_key_epoch) = match event_type {
        "container.grant" => (
            build_grant_state(prev, next_epoch, event_hash, raw_body)?,
            prev.key_epoch,
        ),
        "container.recite" => (
            build_recite_state(
                prev,
                next_epoch,
                event_hash,
                raw_body,
                prev_kek_id,
                prev_kek_pk,
            )?,
            prev.key_epoch,
        ),
        "container.rekey" => (
            build_rekey_state(
                prev,
                next_epoch,
                event_hash,
                raw_body,
                prev_kek_id,
                prev_kek_pk,
            )?,
            next_key_epoch(prev.key_epoch)?,
        ),
        "container.revoke" => (
            build_revoke_state(
                prev,
                next_epoch,
                event_hash,
                raw_body,
                prev_kek_id,
                prev_kek_pk,
            )?,
            next_key_epoch(prev.key_epoch)?,
        ),
        "container.move" => (
            build_move_state(
                prev,
                next_epoch,
                event_hash,
                raw_body,
                prev_kek_id,
                prev_kek_pk,
            )?,
            next_key_epoch(prev.key_epoch)?,
        ),
        other => {
            return Err(SyncError::Crypto(format!(
                "unsupported non-create container eventType {other}"
            )));
        }
    };

    assert_derived_matches(
        &next_state,
        raw_manifest,
        claimed_hash,
        claimed_state,
        next_key_epoch,
    )
}

fn build_grant_state(
    prev: &ReplayedContainerFacts,
    next_epoch: u64,
    event_hash: &str,
    body: &Value,
) -> Result<Value, SyncError> {
    let grant = body
        .get("grant")
        .filter(|v| v.is_object())
        .ok_or_else(|| SyncError::Crypto("container.grant body missing grant".to_owned()))?;
    let stype = req_str(grant, "subjectType", "container.grant")?;
    let sid = req_str(grant, "subjectId", "container.grant")?;
    let mut grants: Vec<Value> = array_field(&prev.state, "directGrants")?
        .into_iter()
        .filter(|g| {
            !(g.get("subjectType").and_then(Value::as_str) == Some(stype)
                && g.get("subjectId").and_then(Value::as_str) == Some(sid))
        })
        .collect();
    grants.push(grant.clone());

    let mut ph = array_field(&prev.state, "referencedPrincipalHeads")?;
    if let Some(head) = body.get("referencedPrincipalHead").filter(|v| !v.is_null()) {
        let pt = req_str(head, "principalType", "referencedPrincipalHead")?;
        let pid = req_str(head, "principalId", "referencedPrincipalHead")?;
        ph.retain(|h| {
            !(h.get("principalType").and_then(Value::as_str) == Some(pt)
                && h.get("principalId").and_then(Value::as_str) == Some(pid))
        });
        ph.push(head.clone());
    }
    let mut uh = array_field(&prev.state, "referencedUserDeviceHeads")?;
    if let Some(head) = body
        .get("referencedUserDeviceHead")
        .filter(|v| !v.is_null())
    {
        let uid = req_str(head, "userId", "referencedUserDeviceHead")?;
        uh.retain(|h| h.get("userId").and_then(Value::as_str) != Some(uid));
        uh.push(head.clone());
    }
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(grants, ph, uh);
    Ok(compose_next_state(
        prev,
        next_epoch,
        event_hash,
        prev.state.get("parentContainerId").cloned(),
        prev.state.get("parentManifestHash").cloned(),
        req_str(&prev.state, "containerKeyEpochId", "prev state")?,
        req_str(&prev.state, "containerKeyPublicKey", "prev state")?,
        &direct_grants,
        &referenced_principal_heads,
        &referenced_user_device_heads,
    ))
}

fn build_recite_state(
    prev: &ReplayedContainerFacts,
    next_epoch: u64,
    event_hash: &str,
    body: &Value,
    prev_kek_id: &str,
    prev_kek_pk: &str,
) -> Result<Value, SyncError> {
    if req_str(body, "containerKeyEpochId", "container.recite body")? != prev_kek_id
        || req_str(body, "containerKeyPublicKey", "container.recite body")? != prev_kek_pk
    {
        return Err(SyncError::Crypto(
            "container.recite must keep the current container KEK epoch and public key".to_owned(),
        ));
    }
    Ok(compose_next_state(
        prev,
        next_epoch,
        event_hash,
        prev.state.get("parentContainerId").cloned(),
        prev.state.get("parentManifestHash").cloned(),
        prev_kek_id,
        prev_kek_pk,
        &array_field(&prev.state, "directGrants")?,
        &array_field(&prev.state, "referencedPrincipalHeads")?,
        &array_field(&prev.state, "referencedUserDeviceHeads")?,
    ))
}

fn build_rekey_state(
    prev: &ReplayedContainerFacts,
    next_epoch: u64,
    event_hash: &str,
    body: &Value,
    prev_kek_id: &str,
    prev_kek_pk: &str,
) -> Result<Value, SyncError> {
    let (new_ep, new_pk) = require_rotated_key(body, prev_kek_id, prev_kek_pk, "container.rekey")?;
    let parent_mh = rotation_parent_mh(prev, body, "container.rekey")?;
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(
            array_field(&prev.state, "directGrants")?,
            array_field(body, "referencedPrincipalHeads")?,
            array_field(body, "referencedUserDeviceHeads")?,
        );
    Ok(compose_next_state(
        prev,
        next_epoch,
        event_hash,
        prev.state.get("parentContainerId").cloned(),
        Some(parent_mh),
        new_ep,
        new_pk,
        &direct_grants,
        &referenced_principal_heads,
        &referenced_user_device_heads,
    ))
}

fn build_revoke_state(
    prev: &ReplayedContainerFacts,
    next_epoch: u64,
    event_hash: &str,
    body: &Value,
    prev_kek_id: &str,
    prev_kek_pk: &str,
) -> Result<Value, SyncError> {
    let (new_ep, new_pk) = require_rotated_key(body, prev_kek_id, prev_kek_pk, "container.revoke")?;
    let parent_mh = rotation_parent_mh(prev, body, "container.revoke")?;
    let stype = req_str(body, "subjectType", "container.revoke body")?;
    let sid = req_str(body, "subjectId", "container.revoke body")?;
    let grants: Vec<Value> = array_field(&prev.state, "directGrants")?
        .into_iter()
        .filter(|g| {
            !(g.get("subjectType").and_then(Value::as_str) == Some(stype)
                && g.get("subjectId").and_then(Value::as_str) == Some(sid))
        })
        .collect();
    let ph: Vec<Value> = array_field(&prev.state, "referencedPrincipalHeads")?
        .into_iter()
        .filter(|h| {
            !(stype == "group"
                && h.get("principalType").and_then(Value::as_str) == Some("group")
                && h.get("principalId").and_then(Value::as_str) == Some(sid))
        })
        .collect();
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(grants, ph, array_field(body, "referencedUserDeviceHeads")?);
    Ok(compose_next_state(
        prev,
        next_epoch,
        event_hash,
        prev.state.get("parentContainerId").cloned(),
        Some(parent_mh),
        new_ep,
        new_pk,
        &direct_grants,
        &referenced_principal_heads,
        &referenced_user_device_heads,
    ))
}

fn build_move_state(
    prev: &ReplayedContainerFacts,
    next_epoch: u64,
    event_hash: &str,
    body: &Value,
    prev_kek_id: &str,
    prev_kek_pk: &str,
) -> Result<Value, SyncError> {
    if prev.parent_id.is_none() || !prev.state.get("systemSlot").is_none_or(Value::is_null) {
        return Err(SyncError::Crypto(
            "root and system containers cannot move".to_owned(),
        ));
    }
    let (new_ep, new_pk) = require_rotated_key(body, prev_kek_id, prev_kek_pk, "container.move")?;
    let new_parent_id = req_str(body, "parentContainerId", "container.move body")?;
    let new_parent_mh = req_str(body, "parentManifestHash", "container.move body")?;
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(
            array_field(&prev.state, "directGrants")?,
            array_field(&prev.state, "referencedPrincipalHeads")?,
            array_field(body, "referencedUserDeviceHeads")?,
        );
    Ok(compose_next_state(
        prev,
        next_epoch,
        event_hash,
        Some(Value::String(new_parent_id.to_owned())),
        Some(Value::String(new_parent_mh.to_owned())),
        new_ep,
        new_pk,
        &direct_grants,
        &referenced_principal_heads,
        &referenced_user_device_heads,
    ))
}

#[allow(clippy::too_many_arguments)]
fn compose_next_state(
    prev: &ReplayedContainerFacts,
    next_epoch: u64,
    event_hash: &str,
    parent_container_id: Option<Value>,
    parent_manifest_hash: Option<Value>,
    container_key_epoch_id: &str,
    container_key_public_key: &str,
    direct_grants: &[Value],
    referenced_principal_heads: &[Value],
    referenced_user_device_heads: &[Value],
) -> Value {
    json!({
        "version": 1,
        "containerId": prev.container_id,
        "organizationId": prev.organization_id,
        "epoch": next_epoch,
        "previousManifestHash": prev.manifest_hash,
        "eventHash": event_hash,
        "parentContainerId": parent_container_id.unwrap_or(Value::Null),
        "parentManifestHash": parent_manifest_hash.unwrap_or(Value::Null),
        "metadataDocumentId": prev.state.get("metadataDocumentId").cloned().unwrap_or(Value::Null),
        "systemSlot": prev.state.get("systemSlot").cloned().unwrap_or(Value::Null),
        "containerKeyEpochId": container_key_epoch_id,
        "containerKeyPublicKey": container_key_public_key,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": referenced_principal_heads,
        "referencedUserDeviceHeads": referenced_user_device_heads,
    })
}

fn require_rotated_key<'a>(
    body: &'a Value,
    prev_ep: &str,
    prev_pk: &str,
    label: &str,
) -> Result<(&'a str, &'a str), SyncError> {
    let ep = req_str(body, "containerKeyEpochId", label)?;
    let pk = req_str(body, "containerKeyPublicKey", label)?;
    if ep == prev_ep || pk == prev_pk {
        return Err(SyncError::Crypto(format!(
            "{label} must rotate both containerKeyEpochId and containerKeyPublicKey"
        )));
    }
    Ok((ep, pk))
}

fn rotation_parent_mh(
    prev: &ReplayedContainerFacts,
    body: &Value,
    label: &str,
) -> Result<Value, SyncError> {
    let body_pmh = body.get("parentManifestHash").and_then(Value::as_str);
    if prev.parent_id.is_none() {
        if body_pmh.is_some() {
            return Err(SyncError::Crypto(format!(
                "{label} on root container must not cite parentManifestHash"
            )));
        }
        Ok(Value::Null)
    } else {
        let pmh = body_pmh.ok_or_else(|| {
            SyncError::Crypto(format!(
                "{label} on child container missing parentManifestHash"
            ))
        })?;
        Ok(Value::String(pmh.to_owned()))
    }
}

fn assert_derived_matches(
    expected_state: &Value,
    raw_manifest: &Value,
    claimed_hash: &str,
    claimed_state: &Value,
    key_epoch: u32,
) -> Result<ReplayedContainerFacts, SyncError> {
    let derived = derive_container_manifest_from_state(expected_state)?;
    if derived.manifest_hash != claimed_hash
        || derived.manifest != *raw_manifest
        || derived.state != *claimed_state
    {
        return Err(SyncError::Crypto(
            "container manifest state disagrees with replayed signed event chain".to_owned(),
        ));
    }
    let container_id = req_str(&derived.state, "containerId", "derived state")?.to_owned();
    let organization_id = req_str(&derived.state, "organizationId", "derived state")?.to_owned();
    let parent_id = derived
        .state
        .get("parentContainerId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok(ReplayedContainerFacts {
        container_id,
        organization_id,
        parent_id,
        manifest_hash: derived.manifest_hash,
        state: derived.state,
        key_epoch,
    })
}

fn array_field(obj: &Value, field: &str) -> Result<Vec<Value>, SyncError> {
    obj.get(field)
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| SyncError::Protocol(format!("missing array field {field}")))
}

fn next_key_epoch(prev: u32) -> Result<u32, SyncError> {
    prev.checked_add(1)
        .ok_or_else(|| SyncError::Protocol("container key epoch overflow".to_owned()))
}
