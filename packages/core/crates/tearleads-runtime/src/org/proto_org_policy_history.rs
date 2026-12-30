//! Protobuf handler & encoder for `EngineOrgService.GetLocalPolicyHistoryPage`.

use serde_json::{Map, Value};
use tearleads_engine::admin::policy_history_page_local::{
    LocalPolicyHistoryPrincipalType, LocalPolicyHistorySnapshot, read_local_policy_history_page,
};
use tearleads_proto::engine::v1::{
    GetLocalPolicyHistoryPageRequest, GetLocalPolicyHistoryPageResponse,
    LocalPolicyHistoryPage as ProtoLocalPolicyHistoryPage,
    PolicyHistoryEntry as ProtoPolicyHistoryEntry,
    PolicyHistoryGrantChange as ProtoPolicyHistoryGrantChange,
    PolicyHistoryGroupChange as ProtoPolicyHistoryGroupChange,
    PolicyHistoryGroupDetailsStatus as ProtoGroupDetailsStatus,
    PolicyHistoryMemberChange as ProtoPolicyHistoryMemberChange,
    PolicyHistoryPrincipalType as ProtoPrincipalType,
};

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{EngineProtoError, require_non_empty};

pub(super) fn get_local_policy_history_page_core<H: EngineHostCallbacks>(
    host: &H,
    request: &GetLocalPolicyHistoryPageRequest,
) -> Result<GetLocalPolicyHistoryPageResponse, EngineProtoError> {
    let organization_id = require_non_empty(&request.organization_id, "organizationId")?;
    let principal_id = require_non_empty(&request.principal_id, "principalId")?;
    let pinned_state_hash = require_non_empty(&request.pinned_state_hash, "pinnedStateHash")?;
    let principal_type = decode_principal_type(request.principal_type)?;
    if let Some(bv) = request.before_version
        && bv < 2
    {
        return Err(EngineProtoError::invalid_argument(
            "beforeVersion must be >= 2",
        ));
    }
    let mut storage = HostStoragePort::new(host);
    let snapshot = read_local_policy_history_page(
        &mut storage,
        organization_id,
        principal_type,
        principal_id,
        pinned_state_hash,
        request.before_version,
    )
    .map_err(|err| {
        EngineProtoError::from_cmd_err(crate::cmd_errors::tagged_err("policy_history_error", err))
    })?;
    let page = snapshot
        .map(|snap| encode_snapshot_proto(principal_type, &snap))
        .transpose()?;
    Ok(GetLocalPolicyHistoryPageResponse { page })
}

fn decode_principal_type(raw: i32) -> Result<LocalPolicyHistoryPrincipalType, EngineProtoError> {
    match ProtoPrincipalType::try_from(raw) {
        Ok(ProtoPrincipalType::Organization) => Ok(LocalPolicyHistoryPrincipalType::Organization),
        Ok(ProtoPrincipalType::Group) => Ok(LocalPolicyHistoryPrincipalType::Group),
        Ok(ProtoPrincipalType::Unspecified) | Err(_) => Err(EngineProtoError::invalid_argument(
            format!("unsupported policy history principalType '{raw}'"),
        )),
    }
}

fn proto_err(msg: impl Into<String>) -> EngineProtoError {
    EngineProtoError::from_cmd_err(("policy_history_error", msg.into()))
}

fn obj<'a>(val: &'a Value, ctx: &str) -> Result<&'a Map<String, Value>, EngineProtoError> {
    val.as_object()
        .ok_or_else(|| proto_err(format!("{ctx} must be object")))
}

fn str_field(map: &Map<String, Value>, key: &str) -> Result<String, EngineProtoError> {
    map.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| proto_err(format!("missing string '{key}'")))
}

fn opt_str_field(map: &Map<String, Value>, key: &str) -> Option<String> {
    map.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn u64_field(map: &Map<String, Value>, key: &str) -> Result<u64, EngineProtoError> {
    map.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| proto_err(format!("missing u64 '{key}'")))
}

fn opt_u64_field(map: &Map<String, Value>, key: &str) -> Option<u64> {
    map.get(key).and_then(Value::as_u64)
}

fn array_field<'a>(
    map: &'a Map<String, Value>,
    key: &str,
) -> Result<&'a [Value], EngineProtoError> {
    map.get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(|| proto_err(format!("missing array '{key}'")))
}

fn encode_member_change(val: &Value) -> Result<ProtoPolicyHistoryMemberChange, EngineProtoError> {
    let m = obj(val, "memberChange")?;
    Ok(ProtoPolicyHistoryMemberChange {
        change_type: str_field(m, "changeType")?,
        user_id: str_field(m, "userId")?,
        previous_role: opt_str_field(m, "previousRole"),
        next_role: opt_str_field(m, "nextRole"),
    })
}

fn encode_grant_change(val: &Value) -> Result<ProtoPolicyHistoryGrantChange, EngineProtoError> {
    let m = obj(val, "grantChange")?;
    Ok(ProtoPolicyHistoryGrantChange {
        container_id: str_field(m, "containerId")?,
        previous_access: opt_str_field(m, "previousAccess"),
        next_access: opt_str_field(m, "nextAccess"),
    })
}

fn encode_group_change(val: &Value) -> Result<ProtoPolicyHistoryGroupChange, EngineProtoError> {
    let m = obj(val, "groupChange")?;
    let status = match str_field(m, "groupDetailsStatus")?.as_str() {
        "ready" => ProtoGroupDetailsStatus::Ready,
        "pending" => ProtoGroupDetailsStatus::Pending,
        "unavailable" => ProtoGroupDetailsStatus::Unavailable,
        other => return Err(proto_err(format!("invalid groupDetailsStatus '{other}'"))),
    };
    let (has_details, changes, grant_changes) = match (m.get("changes"), m.get("grantChanges")) {
        (Some(Value::Array(c)), Some(Value::Array(g))) => (
            true,
            c.iter()
                .map(encode_member_change)
                .collect::<Result<Vec<_>, _>>()?,
            g.iter()
                .map(encode_grant_change)
                .collect::<Result<Vec<_>, _>>()?,
        ),
        _ => (false, Vec::new(), Vec::new()),
    };
    Ok(ProtoPolicyHistoryGroupChange {
        group_id: str_field(m, "groupId")?,
        change_type: str_field(m, "changeType")?,
        previous_version: opt_u64_field(m, "previousVersion"),
        version: u64_field(m, "version")?,
        previous_key_epoch: opt_u64_field(m, "previousKeyEpoch"),
        key_epoch: u64_field(m, "keyEpoch")?,
        group_details_status: status.into(),
        has_details,
        changes,
        grant_changes,
    })
}

fn encode_entry(
    principal_type: LocalPolicyHistoryPrincipalType,
    val: &Value,
) -> Result<ProtoPolicyHistoryEntry, EngineProtoError> {
    let m = obj(val, "entry")?;
    let changes = array_field(m, "changes")?
        .iter()
        .map(encode_member_change)
        .collect::<Result<Vec<_>, _>>()?;
    let (has_group_changes, group_changes) = match (principal_type, m.get("groupChanges")) {
        (LocalPolicyHistoryPrincipalType::Organization, Some(Value::Array(items))) => (
            true,
            items
                .iter()
                .map(encode_group_change)
                .collect::<Result<Vec<_>, _>>()?,
        ),
        _ => (false, Vec::new()),
    };
    Ok(ProtoPolicyHistoryEntry {
        version: u64_field(m, "version")?,
        state_hash: str_field(m, "stateHash")?,
        key_epoch: u64_field(m, "keyEpoch")?,
        member_count: u64_field(m, "memberCount")?,
        signer_user_id: str_field(m, "signerUserId")?,
        signer_user_key_fingerprint: str_field(m, "signerUserKeyFingerprint")?,
        signed_at: str_field(m, "signedAt")?,
        created_at: str_field(m, "createdAt")?,
        changes,
        has_group_changes,
        group_changes,
    })
}

fn encode_snapshot_proto(
    principal_type: LocalPolicyHistoryPrincipalType,
    snap: &LocalPolicyHistorySnapshot,
) -> Result<ProtoLocalPolicyHistoryPage, EngineProtoError> {
    let root = obj(&snap.page, "localPolicyHistoryPage")?;
    let entries = array_field(root, "entries")?
        .iter()
        .map(|entry| encode_entry(principal_type, entry))
        .collect::<Result<Vec<_>, _>>()?;
    let proto_kind = match principal_type {
        LocalPolicyHistoryPrincipalType::Organization => ProtoPrincipalType::Organization,
        LocalPolicyHistoryPrincipalType::Group => ProtoPrincipalType::Group,
    };
    Ok(ProtoLocalPolicyHistoryPage {
        principal_type: proto_kind.into(),
        principal_id: str_field(root, "principalId")?,
        next_before_version: opt_u64_field(root, "nextBeforeVersion"),
        entries,
        is_complete: snap.is_complete,
    })
}
