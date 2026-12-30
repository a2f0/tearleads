//! Typed Protobuf decoder for `RemoteContainerMutationRequest`.

use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_engine::sync::step_attach_recover::RecoverDetachedTargetSlot;
use tearleads_proto::engine::v1::{
    RemoteContainerMutationOperation, RemoteContainerMutationRequest,
};

use crate::auth::proto_identity::InstalledRootIdentity;
use crate::auth::proto_remote_auth_shared::{decode_operation_enum, opt_string};
use crate::containers::commands_remote_containers_parse::{
    ContainerMutationOp, ContainerMutationSpec,
};
use crate::proto_dispatch::{EngineProtoError, require_non_empty, require_opt_non_empty};
use crate::remote::commands_remote_recover_attachments::MAX_RECOVER_TARGETS_PER_CALL;
use crate::sync::proto_sync_creds::decode_author_proto;

/// Decoded `RemoteContainerMutationRequest` payload routed by `commands_remote`.
pub(crate) enum DecodedRemoteContainerMutation {
    VerifyDocumentHistory {
        local_id: String,
        document_id: String,
        app_kind: String,
    },
    ReadFolderAccess {
        container_id: String,
    },
    ReadDocumentAccess {
        document_id: String,
    },
    ExportDocumentProvenance {
        document_id: String,
        trust_manifest_json: Option<String>,
    },
    RecoverDetachedAttachments {
        local_id: String,
        document_id: String,
        targets: Vec<RecoverDetachedTargetSlot>,
    },
    Mutation(Box<ContainerMutationSpec>),
}

fn decode_mutation_op(
    op: RemoteContainerMutationOperation,
    req: &RemoteContainerMutationRequest,
) -> Result<ContainerMutationOp, EngineProtoError> {
    let container_id = || {
        let id = require_opt_non_empty(req.container_id.as_deref(), "containerId");
        id.map(str::to_owned)
    };
    let user_id = || {
        let id = require_opt_non_empty(req.subject_id.as_deref(), "subjectId");
        id.map(str::to_owned)
    };
    match op {
        RemoteContainerMutationOperation::Share => Ok(ContainerMutationOp::ShareWithPerson {
            container_id: container_id()?,
            user_id: user_id()?,
            access_level: require_opt_non_empty(req.access_level.as_deref(), "accessLevel")?
                .to_owned(),
            read_model_cursor: None,
        }),
        RemoteContainerMutationOperation::Revoke => Ok(ContainerMutationOp::Revoke {
            container_id: container_id()?,
            user_id: user_id()?,
        }),
        RemoteContainerMutationOperation::Unspecified
        | RemoteContainerMutationOperation::VerifyDocumentHistory
        | RemoteContainerMutationOperation::ReadFolderAccess
        | RemoteContainerMutationOperation::ReadDocumentAccess
        | RemoteContainerMutationOperation::ExportDocumentProvenance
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
    open_root_identity: Option<&InstalledRootIdentity>,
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
        RemoteContainerMutationOperation::ReadFolderAccess => {
            let container_id = require_opt_non_empty(req.container_id.as_deref(), "containerId")?;
            Ok(DecodedRemoteContainerMutation::ReadFolderAccess {
                container_id: container_id.to_owned(),
            })
        }
        RemoteContainerMutationOperation::ReadDocumentAccess => {
            let document_id = require_opt_non_empty(req.document_id.as_deref(), "documentId")?;
            Ok(DecodedRemoteContainerMutation::ReadDocumentAccess {
                document_id: document_id.to_owned(),
            })
        }
        RemoteContainerMutationOperation::ExportDocumentProvenance => {
            let document_id = require_opt_non_empty(req.document_id.as_deref(), "documentId")?;
            let trust_manifest_json =
                opt_string(req.trust_manifest_json.as_deref(), "trustManifestJson")?;
            Ok(DecodedRemoteContainerMutation::ExportDocumentProvenance {
                document_id: document_id.to_owned(),
                trust_manifest_json,
            })
        }
        RemoteContainerMutationOperation::RecoverDetachedAttachments => {
            decode_recover_detached_attachments(req)
        }
        RemoteContainerMutationOperation::Share | RemoteContainerMutationOperation::Revoke => {
            let parsed_op = decode_mutation_op(op, req)?;
            Ok(DecodedRemoteContainerMutation::Mutation(Box::new(
                ContainerMutationSpec {
                    author: decode_author_proto(req.author.as_ref(), open_root_identity)?,
                    op: parsed_op,
                },
            )))
        }
    }
}
