//! Wire JSON parser for server-to-client WebSocket frames (`WsServerMessage`).

use serde_json::{Map, Value};

use crate::sync::SyncError;
use crate::sync::transport::ws_codec::{
    DocumentMutationHintKind, MAX_WS_MEMBERSHIPS_REVISION_LEN, MAX_WS_READ_MODEL_CURSOR_LEN,
    WsServerMessage,
};

/// Parses one UTF-8 server WebSocket text frame into a typed [`WsServerMessage`].
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the frame is malformed JSON or has an
/// unknown type or missing required fields.
pub fn parse_ws_server_message(text: &str) -> Result<WsServerMessage, SyncError> {
    let parsed: Value = serde_json::from_str(text)
        .map_err(|err| SyncError::Protocol(format!("invalid WS server JSON: {err}")))?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| SyncError::protocol("WS server frame must be a JSON object"))?;
    let msg_type = req_str(obj, "type")?;
    match msg_type {
        "known_containers_ack" => Ok(WsServerMessage::KnownContainersAck {
            container_ids: req_str_vec(obj, "containerIds")?,
            declaration_id: req_str(obj, "declarationId")?.to_owned(),
            organization_memberships_revision: opt_str(obj, "organizationMembershipsRevision")
                .filter(|s| s.len() <= MAX_WS_MEMBERSHIPS_REVISION_LEN),
        }),
        "known_organizations_ack" => Ok(WsServerMessage::KnownOrganizationsAck {
            declaration_id: req_str(obj, "declarationId")?.to_owned(),
            organization_id: opt_str(obj, "organizationId"),
            authorized: obj
                .get("authorized")
                .and_then(Value::as_bool)
                .ok_or_else(|| {
                    SyncError::protocol("known_organizations_ack missing bool authorized")
                })?,
            read_model_cursor: opt_str(obj, "readModelCursor")
                .filter(|s| s.len() <= MAX_WS_READ_MODEL_CURSOR_LEN),
        }),
        "resync_required" => Ok(WsServerMessage::ResyncRequired {
            container_ids: req_str_vec(obj, "containerIds")?,
        }),
        "organization_read_model_changed" => Ok(WsServerMessage::OrganizationReadModelChanged {
            organization_id: req_str(obj, "organizationId")?.to_owned(),
            cursor: req_str(obj, "cursor")?.to_owned(),
        }),
        "organization_read_model_access_revoked" => {
            Ok(WsServerMessage::OrganizationReadModelAccessRevoked {
                organization_id: req_str(obj, "organizationId")?.to_owned(),
            })
        }
        "document_update_created" => Ok(WsServerMessage::DocumentUpdateCreated {
            container_ids: req_str_vec(obj, "containerIds")?,
            document_id: req_str(obj, "documentId")?.to_owned(),
            update_ids: opt_str_vec(obj, "updateIds")?,
            attachment_repair: obj
                .get("attachmentRepair")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }),
        "document_mutation_created" => {
            let kind = match req_str(obj, "eventType")? {
                "document.link" => DocumentMutationHintKind::Link,
                "document.purge" => DocumentMutationHintKind::Purge,
                "document.unlink" => DocumentMutationHintKind::Unlink,
                other => {
                    return Err(SyncError::Protocol(format!(
                        "unknown document_mutation_created eventType: {other}"
                    )));
                }
            };
            Ok(WsServerMessage::DocumentMutationCreated {
                container_ids: req_str_vec(obj, "containerIds")?,
                document_id: req_str(obj, "documentId")?.to_owned(),
                event_type: kind,
            })
        }
        "container_mutation_created" => Ok(WsServerMessage::ContainerMutationCreated {
            container_id: req_str(obj, "containerId")?.to_owned(),
            event_type: req_str(obj, "eventType")?.to_owned(),
            parent_id: opt_str(obj, "parentId"),
            previous_parent_id: opt_str(obj, "previousParentId"),
            updated_at: req_str(obj, "updatedAt")?.to_owned(),
        }),
        "container_children_changed" => Ok(WsServerMessage::ContainerChildrenChanged {
            container_ids: req_str_vec(obj, "containerIds")?,
        }),
        "container_path_changed" => Ok(WsServerMessage::ContainerPathChanged {
            container_ids: req_str_vec(obj, "containerIds")?,
        }),
        "shared_with_you" => Ok(WsServerMessage::SharedWithYou {
            user_id: req_str(obj, "userId")?.to_owned(),
        }),
        "organization_memberships_changed" => Ok(WsServerMessage::OrganizationMembershipsChanged {
            user_id: req_str(obj, "userId")?.to_owned(),
        }),
        "user_registered" => Ok(WsServerMessage::UserRegistered {
            user_id: req_str(obj, "userId")?.to_owned(),
            fingerprint: opt_str(obj, "fingerprint"),
        }),
        "user_key_epoch_changed" => Ok(WsServerMessage::UserKeyEpochChanged {
            user_id: req_str(obj, "userId")?.to_owned(),
            key_epoch: obj
                .get("keyEpoch")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .filter(|&ep| ep > 0)
                .ok_or_else(|| SyncError::protocol("user_key_epoch_changed invalid keyEpoch"))?,
        }),
        other => Err(SyncError::Protocol(format!(
            "unsupported WS server message type: {other}"
        ))),
    }
}

#[inline(never)]
fn req_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a str, SyncError> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("WS frame missing string field {key}")))
}

#[inline(never)]
fn opt_str(obj: &Map<String, Value>, key: &str) -> Option<String> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

#[inline(never)]
fn parse_str_array(arr: &[Value], key: &str) -> Result<Vec<String>, SyncError> {
    arr.iter()
        .map(|v| {
            v.as_str()
                .map(str::to_owned)
                .ok_or_else(|| SyncError::Protocol(format!("WS frame {key} item must be a string")))
        })
        .collect()
}

#[inline(never)]
fn req_str_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<String>, SyncError> {
    let arr = obj
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol(format!("WS frame missing array field {key}")))?;
    parse_str_array(arr, key)
}

#[inline(never)]
fn opt_str_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<String>, SyncError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(arr)) => parse_str_array(arr, key),
        Some(_) => Err(SyncError::Protocol(format!(
            "WS frame field {key} must be an array"
        ))),
    }
}
