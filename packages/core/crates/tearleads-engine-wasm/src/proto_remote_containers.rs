//! Typed Protobuf decoder for `RemoteContainerMutationRequest`.

use serde_json::Value;
use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_engine::sync::crypto_kek_seal::ContainerKekKeyringEntryInput;
use tearleads_engine::sync::step_attach_recover::RecoverDetachedTargetSlot;
use tearleads_proto::engine::v1::{
    RemoteContainerMutationOperation, RemoteContainerMutationRequest, RemoteShareRecipient,
    RemoteShareRecipientKind,
};
use zeroize::Zeroizing;

use crate::commands_remote_containers_parse::{
    ContainerMutationOp, ContainerMutationSpec, OwnedShareRecipient,
};
use crate::commands_remote_recover_attachments::MAX_RECOVER_TARGETS_PER_CALL;
use crate::proto_dispatch::{EngineProtoError, require_non_empty, require_opt_non_empty};
use crate::proto_remote_auth_shared::{decode_operation_enum, opt_string};
use crate::proto_sync_creds::{
    decode_caller_keys_proto, decode_explicit_author_proto, decode_group_policies_proto,
    decode_known_keks_proto, decode_signer_public_keys_proto, decode_user_targets_proto,
};

/// Decoded `RemoteContainerMutationRequest` payload routed by `commands_remote`.
pub(crate) enum DecodedRemoteContainerMutation {
    VerifyDocumentHistory {
        local_id: String,
        document_id: String,
        app_kind: String,
    },
    RecoverDetachedAttachments {
        local_id: String,
        document_id: String,
        targets: Vec<RecoverDetachedTargetSlot>,
    },
    Mutation(Box<ContainerMutationSpec>),
}

pub(crate) fn decode_json_object_str(raw: &str, field: &str) -> Result<Value, EngineProtoError> {
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|err| EngineProtoError::invalid_argument(format!("invalid '{field}': {err}")))?;
    if !parsed.is_object() {
        return Err(EngineProtoError::invalid_argument(format!(
            "'{field}' must encode a JSON object"
        )));
    }
    Ok(parsed)
}

pub(crate) fn decode_req_json_object(
    raw: Option<&str>,
    field: &str,
) -> Result<Value, EngineProtoError> {
    let text = require_opt_non_empty(raw, field)?;
    decode_json_object_str(text, field)
}

pub(crate) fn decode_opt_json_object(
    raw: Option<&str>,
    field: &str,
) -> Result<Option<Value>, EngineProtoError> {
    raw.map(|text| decode_json_object_str(text, field))
        .transpose()
}

fn decode_share_recipient(
    raw: Option<&RemoteShareRecipient>,
) -> Result<OwnedShareRecipient, EngineProtoError> {
    let rec =
        raw.ok_or_else(|| EngineProtoError::invalid_argument("missing 'recipient' object"))?;
    let access_level = require_non_empty(&rec.access_level, "recipient.accessLevel")?.to_owned();
    match RemoteShareRecipientKind::try_from(rec.kind) {
        Ok(RemoteShareRecipientKind::User) => Ok(OwnedShareRecipient::User {
            user_id: require_non_empty(&rec.subject_id, "recipient.userId")?.to_owned(),
            access_level,
        }),
        Ok(RemoteShareRecipientKind::Group) => Ok(OwnedShareRecipient::Group {
            principal_id: require_non_empty(&rec.subject_id, "recipient.principalId")?.to_owned(),
            access_level,
        }),
        _ => Err(EngineProtoError::invalid_argument(format!(
            "unknown recipient kind '{}'",
            rec.kind
        ))),
    }
}

fn decode_rekey_op(
    req: &RemoteContainerMutationRequest,
) -> Result<ContainerMutationOp, EngineProtoError> {
    let keyring_entries_override =
        if req.has_keyring_entries_override || !req.keyring_entries_override.is_empty() {
            let mut entries = Vec::with_capacity(req.keyring_entries_override.len());
            for entry in &req.keyring_entries_override {
                let epoch_id = require_non_empty(
                    &entry.container_key_epoch_id,
                    "keyringEntriesOverride.containerKeyEpochId",
                )?
                .to_owned();
                if entry.key_material.len() != 32 {
                    return Err(EngineProtoError::invalid_argument(
                        "'keyMaterial' must be exactly 32 bytes",
                    ));
                }
                let mut key_material = Zeroizing::new([0u8; 32]);
                key_material.copy_from_slice(&entry.key_material);
                entries.push(ContainerKekKeyringEntryInput {
                    container_key_epoch_id: epoch_id,
                    key_material,
                });
            }
            Some(entries)
        } else {
            None
        };
    Ok(ContainerMutationOp::Rekey {
        projection: decode_req_json_object(req.projection_json.as_deref(), "projection")?,
        keyring_entries_override,
    })
}

fn decode_mutation_op(
    op: RemoteContainerMutationOperation,
    req: &RemoteContainerMutationRequest,
) -> Result<ContainerMutationOp, EngineProtoError> {
    match op {
        RemoteContainerMutationOperation::Create => {
            let mut grants = Vec::with_capacity(req.initial_group_grants.len());
            for g in &req.initial_group_grants {
                grants.push((
                    require_non_empty(&g.principal_id, "initialGroupGrants.principalId")?
                        .to_owned(),
                    require_non_empty(&g.access_level, "initialGroupGrants.accessLevel")?
                        .to_owned(),
                ));
            }
            Ok(ContainerMutationOp::Create {
                parent_projection: decode_req_json_object(
                    req.parent_projection_json.as_deref(),
                    "parentProjection",
                )?,
                container_id: opt_string(req.container_id.as_deref(), "containerId")?,
                metadata_document_id: opt_string(
                    req.metadata_document_id.as_deref(),
                    "metadataDocumentId",
                )?,
                system_slot: opt_string(req.system_slot.as_deref(), "systemSlot")?,
                initial_group_grants: grants,
            })
        }
        RemoteContainerMutationOperation::Share => Ok(ContainerMutationOp::Share {
            container_id: require_opt_non_empty(req.container_id.as_deref(), "containerId")?
                .to_owned(),
            initial_projection: decode_req_json_object(
                req.projection_json.as_deref(),
                "projection",
            )?,
            recipient: decode_share_recipient(req.recipient.as_ref())?,
            read_model_cursor: opt_string(req.read_model_cursor.as_deref(), "readModelCursor")?,
        }),
        RemoteContainerMutationOperation::Move => {
            let source_projection =
                decode_opt_json_object(req.source_projection_json.as_deref(), "sourceProjection")?;
            let dest_projection =
                decode_opt_json_object(req.dest_projection_json.as_deref(), "destProjection")?;
            let container_id = opt_string(req.container_id.as_deref(), "containerId")?;
            let destination_parent_id =
                opt_string(req.destination_parent_id.as_deref(), "destinationParentId")?;
            let has_projs = source_projection.is_some() && dest_projection.is_some();
            let has_ids = container_id.is_some() && destination_parent_id.is_some();
            if !has_projs && !has_ids {
                return Err(EngineProtoError::invalid_argument(
                    "move requires (sourceProjection, destProjection) or (containerId, destinationParentId)",
                ));
            }
            Ok(ContainerMutationOp::Move {
                source_projection,
                dest_projection,
                container_id,
                destination_parent_id,
                adopt_applied_move: req.adopt_applied_move,
            })
        }
        RemoteContainerMutationOperation::Rekey => decode_rekey_op(req),
        RemoteContainerMutationOperation::Revoke => Ok(ContainerMutationOp::Revoke {
            projection: decode_req_json_object(req.projection_json.as_deref(), "projection")?,
            subject_type: require_opt_non_empty(req.subject_type.as_deref(), "subjectType")?
                .to_owned(),
            subject_id: require_opt_non_empty(req.subject_id.as_deref(), "subjectId")?.to_owned(),
        }),
        RemoteContainerMutationOperation::Unspecified
        | RemoteContainerMutationOperation::VerifyDocumentHistory
        | RemoteContainerMutationOperation::RecoverDetachedAttachments => Err(
            EngineProtoError::invalid_argument("unexpected non-mutation container operation"),
        ),
    }
}

fn decode_recover_detached_attachments(
    req: &RemoteContainerMutationRequest,
) -> Result<DecodedRemoteContainerMutation, EngineProtoError> {
    if req.attachments.len() > MAX_RECOVER_TARGETS_PER_CALL {
        return Err(EngineProtoError::invalid_argument(format!(
            "recoverDetachedAttachments accepts at most {MAX_RECOVER_TARGETS_PER_CALL} attachments"
        )));
    }
    let mut targets = Vec::with_capacity(req.attachments.len());
    for entry in &req.attachments {
        targets.push(RecoverDetachedTargetSlot {
            slot_id: require_non_empty(&entry.slot_id, "attachments.slotId")?.to_owned(),
            name: require_non_empty(&entry.name, "attachments.name")?.to_owned(),
            mime_type: opt_string(entry.mime_type.as_deref(), "attachments.mimeType")?,
            byte_length: entry.byte_length,
            content_sha256: require_non_empty(&entry.content_sha256, "attachments.contentSha256")?
                .to_owned(),
        });
    }
    Ok(DecodedRemoteContainerMutation::RecoverDetachedAttachments {
        local_id: require_opt_non_empty(req.local_id.as_deref(), "localId")?.to_owned(),
        document_id: require_opt_non_empty(req.document_id.as_deref(), "documentId")?.to_owned(),
        targets,
    })
}

/// Decodes a typed `RemoteContainerMutationRequest`.
pub(crate) fn decode_remote_container_mutation_request(
    req: &RemoteContainerMutationRequest,
) -> Result<DecodedRemoteContainerMutation, EngineProtoError> {
    let op: RemoteContainerMutationOperation =
        decode_operation_enum(req.operation, "RemoteContainerMutationRequest")?;
    match op {
        RemoteContainerMutationOperation::Unspecified => Err(EngineProtoError::invalid_argument(
            "missing required 'operation' on RemoteContainerMutationRequest",
        )),
        RemoteContainerMutationOperation::VerifyDocumentHistory => {
            Ok(DecodedRemoteContainerMutation::VerifyDocumentHistory {
                local_id: require_opt_non_empty(req.local_id.as_deref(), "localId")?.to_owned(),
                document_id: require_opt_non_empty(req.document_id.as_deref(), "documentId")?
                    .to_owned(),
                app_kind: opt_string(req.app_kind.as_deref(), "appKind")?
                    .unwrap_or_else(|| DOCUMENTS_APP_KIND.to_owned()),
            })
        }
        RemoteContainerMutationOperation::RecoverDetachedAttachments => {
            decode_recover_detached_attachments(req)
        }
        RemoteContainerMutationOperation::Create
        | RemoteContainerMutationOperation::Share
        | RemoteContainerMutationOperation::Move
        | RemoteContainerMutationOperation::Rekey
        | RemoteContainerMutationOperation::Revoke => {
            let parsed_op = decode_mutation_op(op, req)?;
            Ok(DecodedRemoteContainerMutation::Mutation(Box::new(
                ContainerMutationSpec {
                    author: decode_explicit_author_proto(req.author.as_ref())?,
                    caller_keys: decode_caller_keys_proto(req.caller_keys.as_ref()),
                    user_targets: decode_user_targets_proto(&req.user_targets)?,
                    group_policies: decode_group_policies_proto(&req.group_policies)?,
                    signer_public_keys: decode_signer_public_keys_proto(&req.signer_public_keys)?,
                    known_keks: decode_known_keks_proto(&req.known_keks)?,
                    op: parsed_op,
                },
            )))
        }
    }
}
