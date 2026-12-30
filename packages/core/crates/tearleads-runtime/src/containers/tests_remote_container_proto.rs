//! Field-level and negative decoder assertions for typed
//! `RemoteContainerMutationRequest` (all 4 operations).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_proto::engine::v1::{
    RemoteContainerMutationOperation, RemoteContainerMutationRequest,
    RemoteDetachedAttachmentTarget, SyncAuthorCredentials,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::commands_remote_containers_parse::ContainerMutationOp;
use crate::containers::proto_remote_containers::{
    DecodedRemoteContainerMutation, decode_remote_container_mutation_request,
};

pub(crate) const HEX64_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
pub(crate) const HEX64_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

fn cm_req(
    op: RemoteContainerMutationOperation,
    build: impl FnOnce(&mut RemoteContainerMutationRequest),
) -> RemoteContainerMutationRequest {
    let mut r = RemoteContainerMutationRequest::default();
    r.operation = op.into();
    build(&mut r);
    r
}

pub(crate) fn sample_author() -> SyncAuthorCredentials {
    SyncAuthorCredentials {
        organization_id: "org-1".to_owned(),
        signer_user_id: "u-1".to_owned(),
        signer_device_id: Some("d-1".to_owned()),
        use_enrolled_device_signer: false,
        signer_public_key: Some(vec![1; 4]),
        signer_secret_key: Some(vec![2; 4]),
        use_open_root_identity: false,
        root_signing_key_fingerprint: None,
    }
}

#[test]
fn container_mutation_decoder_preserves_share_fields() {
    let request = cm_req(RemoteContainerMutationOperation::Share, |r| {
        r.author = Some(sample_author());
        r.container_id = Some("c-1".to_owned());
        r.subject_id = Some("u-2".to_owned());
        r.access_level = Some("write".to_owned());
    });
    // The engine reads the folder itself, and knows how far it has read the organization.
    assert!(matches!(
        decode_remote_container_mutation_request(&request, None).unwrap(),
        DecodedRemoteContainerMutation::Mutation(ref spec)
            if matches!(
                spec.op,
                ContainerMutationOp::ShareWithPerson {
                    ref container_id,
                    ref user_id,
                    ref access_level,
                    read_model_cursor: None,
                } if container_id == "c-1" && user_id == "u-2" && access_level == "write"
            )
    ));
}

#[test]
fn container_mutation_decoder_preserves_revoke_verify_and_recover_fields() {
    let revoke = decode_remote_container_mutation_request(
        &cm_req(RemoteContainerMutationOperation::Revoke, |r| {
            r.author = Some(sample_author());
            r.container_id = Some("c-1".to_owned());
            r.subject_id = Some("u-2".to_owned());
        }),
        None,
    )
    .unwrap();
    assert!(matches!(
        revoke,
        DecodedRemoteContainerMutation::Mutation(ref s)
            if matches!(
                s.op,
                ContainerMutationOp::Revoke { ref container_id, ref user_id }
                    if container_id == "c-1" && user_id == "u-2"
            )
    ));

    let verify = decode_remote_container_mutation_request(
        &cm_req(
            RemoteContainerMutationOperation::VerifyDocumentHistory,
            |r| {
                r.local_id = Some("loc-1".to_owned());
                r.document_id = Some("doc-1".to_owned());
                r.app_kind = Some("notes".to_owned());
            },
        ),
        None,
    )
    .unwrap();
    assert!(matches!(
        verify,
        DecodedRemoteContainerMutation::VerifyDocumentHistory {
            ref local_id,
            ref document_id,
            ref app_kind,
        } if local_id == "loc-1" && document_id == "doc-1" && app_kind == "notes"
    ));

    let read = decode_remote_container_mutation_request(
        &cm_req(RemoteContainerMutationOperation::ReadFolderAccess, |r| {
            r.container_id = Some("c-1".to_owned());
        }),
        None,
    )
    .unwrap();
    assert!(matches!(
        read,
        DecodedRemoteContainerMutation::ReadFolderAccess { ref container_id }
            if container_id == "c-1"
    ));

    let read_doc = decode_remote_container_mutation_request(
        &cm_req(RemoteContainerMutationOperation::ReadDocumentAccess, |r| {
            r.document_id = Some("d-1".to_owned());
        }),
        None,
    )
    .unwrap();
    assert!(matches!(
        read_doc,
        DecodedRemoteContainerMutation::ReadDocumentAccess { ref document_id }
            if document_id == "d-1"
    ));

    let recover = decode_remote_container_mutation_request(
        &cm_req(
            RemoteContainerMutationOperation::RecoverDetachedAttachments,
            |r| {
                r.local_id = Some("loc-1".to_owned());
                r.document_id = Some("doc-1".to_owned());
                r.attachments = vec![RemoteDetachedAttachmentTarget {
                    slot_id: "slot-1".to_owned(),
                    name: "photo.jpg".to_owned(),
                    mime_type: Some("image/jpeg".to_owned()),
                    byte_length: 4096,
                    content_sha256: HEX64_A.to_owned(),
                }];
            },
        ),
        None,
    )
    .unwrap();
    assert!(matches!(
        recover,
        DecodedRemoteContainerMutation::RecoverDetachedAttachments { ref targets, .. }
            if targets.len() == 1 && targets[0].byte_length == 4096
    ));
}

#[test]
fn container_mutation_decoder_preserves_export_provenance_fields() {
    let export_prov = decode_remote_container_mutation_request(
        &cm_req(
            RemoteContainerMutationOperation::ExportDocumentProvenance,
            |r| {
                r.document_id = Some("d-2".to_owned());
                r.trust_manifest_json = Some("{\"version\":1}".to_owned());
            },
        ),
        None,
    )
    .unwrap();
    assert!(matches!(
        export_prov,
        DecodedRemoteContainerMutation::ExportDocumentProvenance {
            ref document_id,
            ref trust_manifest_json,
        } if document_id == "d-2" && trust_manifest_json.as_deref() == Some("{\"version\":1}")
    ));
}

#[test]
fn container_mutation_decoder_rejects_invalid_inputs() {
    for bad_cm in [
        RemoteContainerMutationRequest::default(),
        cm_req(RemoteContainerMutationOperation::Revoke, |r| {
            r.author = Some(sample_author());
            r.subject_id = Some("u-2".to_owned());
        }),
        cm_req(RemoteContainerMutationOperation::Revoke, |r| {
            r.author = Some(sample_author());
            r.container_id = Some("c-1".to_owned());
        }),
        cm_req(RemoteContainerMutationOperation::Share, |r| {
            r.author = Some(sample_author());
            r.container_id = Some("c-1".to_owned());
            r.subject_id = Some("u-2".to_owned());
        }),
        cm_req(RemoteContainerMutationOperation::Share, |r| {
            r.author = Some(sample_author());
            r.container_id = Some("c-1".to_owned());
            r.access_level = Some("read".to_owned());
        }),
        cm_req(
            RemoteContainerMutationOperation::RecoverDetachedAttachments,
            |r| {
                r.local_id = Some("loc-1".to_owned());
                r.document_id = Some("doc-1".to_owned());
                r.attachments = vec![sample_attachment("s", HEX64_A); 257];
            },
        ),
        cm_req(
            RemoteContainerMutationOperation::RecoverDetachedAttachments,
            |r| {
                r.local_id = Some("loc-1".to_owned());
                r.document_id = Some("doc-1".to_owned());
                r.attachments = vec![sample_attachment("", HEX64_A)];
            },
        ),
        cm_req(
            RemoteContainerMutationOperation::RecoverDetachedAttachments,
            |r| {
                r.local_id = Some("loc-1".to_owned());
                r.document_id = Some("doc-1".to_owned());
                r.attachments = vec![sample_attachment("s-1", "")];
            },
        ),
    ] {
        let Err(err) = decode_remote_container_mutation_request(&bad_cm, None) else {
            panic!("expected invalid_argument for malformed container mutation");
        };
        assert_eq!(err.code, ErrorCode::InvalidArgument);
    }
}

fn sample_attachment(slot_id: &str, content_sha256: &str) -> RemoteDetachedAttachmentTarget {
    RemoteDetachedAttachmentTarget {
        slot_id: slot_id.to_owned(),
        name: "f".to_owned(),
        mime_type: None,
        byte_length: 1,
        content_sha256: content_sha256.to_owned(),
    }
}
