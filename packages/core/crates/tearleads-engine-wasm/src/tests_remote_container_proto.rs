//! Field-level and negative decoder assertions for typed
//! `RemoteContainerMutationRequest` (all 4 operations).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;

use tearleads_proto::engine::v1::{
    RemoteContainerMutationOperation, RemoteContainerMutationRequest,
    RemoteDetachedAttachmentTarget, RemoteShareRecipient, RemoteShareRecipientKind,
    SyncAuthorCredentials, SyncCallerUnwrapKeys, SyncGroupPrincipalPolicy,
    SyncTrustedSignerPublicKey, SyncUserEncryptionTarget,
};
use tearleads_proto::v1::ErrorCode;

use crate::commands_remote_containers_parse::{ContainerMutationOp, ContainerMutationSpec};
use crate::proto_remote_containers::{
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
    }
}

fn attach_base_container_creds(r: &mut RemoteContainerMutationRequest) {
    r.author = Some(sample_author());
    r.caller_keys = Some(SyncCallerUnwrapKeys {
        user_secret_keys_by_fingerprint: HashMap::from([("fp1".to_owned(), vec![9; 4])]),
        group_secret_keys_by_epoch_id: HashMap::new(),
    });
    r.user_targets = vec![SyncUserEncryptionTarget {
        user_id: "u-2".to_owned(),
        user_device_state_hash: HEX64_A.to_owned(),
        user_key_epoch: 2,
        public_key: vec![5; 4],
        key_fingerprint: HEX64_B.to_owned(),
    }];
    r.group_policies = vec![SyncGroupPrincipalPolicy {
        principal_id: "grp-1".to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash: HEX64_A.to_owned(),
        key_fingerprint: HEX64_B.to_owned(),
        encapsulation_public_key: vec![6; 4],
        member_user_ids: vec!["u-1".to_owned()],
        historical_heads: Vec::new(),
    }];
    r.signer_public_keys = vec![SyncTrustedSignerPublicKey {
        user_id: "u-1".to_owned(),
        device_id: "d-1".to_owned(),
        key_fingerprint: HEX64_A.to_owned(),
        public_key: vec![7; 4],
    }];
    r.known_keks = HashMap::from([("ep-1".to_owned(), vec![0xaa; 32])]);
}

/// What the engine makes of a request to share "c-1" with `subject_id`.
fn decoded_share(
    kind: RemoteShareRecipientKind,
    subject_id: &str,
    access_level: &str,
    of_the_page: impl FnOnce(&mut RemoteContainerMutationRequest),
) -> Box<ContainerMutationSpec> {
    let request = cm_req(RemoteContainerMutationOperation::Share, |r| {
        attach_base_container_creds(r);
        r.container_id = Some("c-1".to_owned());
        r.recipient = Some(RemoteShareRecipient {
            kind: kind.into(),
            subject_id: subject_id.to_owned(),
            access_level: access_level.to_owned(),
        });
        of_the_page(r);
    });
    match decode_remote_container_mutation_request(&request).unwrap() {
        DecodedRemoteContainerMutation::Mutation(spec) => spec,
        _ => panic!("expected share mutation"),
    }
}

#[test]
fn container_mutation_decoder_preserves_share_fields() {
    let spec = decoded_share(RemoteShareRecipientKind::Group, "grp-1", "read", |r| {
        r.projection_json = Some("{}".to_owned());
        r.read_model_cursor = Some("cur-9".to_owned());
    });
    assert_eq!(spec.known_keks.get("ep-1").map(|k| k[0]), Some(0xaa));
    assert!(matches!(
        spec.op,
        ContainerMutationOp::ShareWithGroup {
            ref container_id,
            ref group_id,
            ref access_level,
            read_model_cursor: Some(ref c),
            ..
        } if container_id == "c-1" && group_id == "grp-1" && access_level == "read" && c == "cur-9"
    ));

    // The engine reads the folder itself, and knows how far it has read the organization.
    let spec = decoded_share(RemoteShareRecipientKind::User, "u-2", "write", |_| {});
    assert!(matches!(
        spec.op,
        ContainerMutationOp::ShareWithPerson {
            ref container_id,
            ref user_id,
            ref access_level,
            read_model_cursor: None,
        } if container_id == "c-1" && user_id == "u-2" && access_level == "write"
    ));
}

#[test]
fn container_mutation_decoder_preserves_revoke_verify_and_recover_fields() {
    let revoke = decode_remote_container_mutation_request(&cm_req(
        RemoteContainerMutationOperation::Revoke,
        |r| {
            attach_base_container_creds(r);
            r.container_id = Some("c-1".to_owned());
            r.subject_id = Some("u-2".to_owned());
        },
    ))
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

    let verify = decode_remote_container_mutation_request(&cm_req(
        RemoteContainerMutationOperation::VerifyDocumentHistory,
        |r| {
            r.local_id = Some("loc-1".to_owned());
            r.document_id = Some("doc-1".to_owned());
            r.app_kind = Some("notes".to_owned());
        },
    ))
    .unwrap();
    assert!(matches!(
        verify,
        DecodedRemoteContainerMutation::VerifyDocumentHistory {
            ref local_id,
            ref document_id,
            ref app_kind,
        } if local_id == "loc-1" && document_id == "doc-1" && app_kind == "notes"
    ));

    let recover = decode_remote_container_mutation_request(&cm_req(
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
    ))
    .unwrap();
    assert!(matches!(
        recover,
        DecodedRemoteContainerMutation::RecoverDetachedAttachments { ref targets, .. }
            if targets.len() == 1 && targets[0].byte_length == 4096
    ));
}

#[test]
fn container_mutation_decoder_rejects_invalid_inputs() {
    for bad_cm in [
        RemoteContainerMutationRequest::default(),
        cm_req(RemoteContainerMutationOperation::Revoke, |r| {
            attach_base_container_creds(r);
            r.subject_id = Some("u-2".to_owned());
        }),
        cm_req(RemoteContainerMutationOperation::Revoke, |r| {
            attach_base_container_creds(r);
            r.container_id = Some("c-1".to_owned());
        }),
        cm_req(RemoteContainerMutationOperation::Share, |r| {
            attach_base_container_creds(r);
            r.container_id = Some("c-1".to_owned());
            r.projection_json = Some("{}".to_owned());
            r.recipient = Some(RemoteShareRecipient {
                kind: RemoteShareRecipientKind::Unspecified.into(),
                subject_id: "u-2".to_owned(),
                access_level: "read".to_owned(),
            });
        }),
        cm_req(RemoteContainerMutationOperation::Revoke, |r| {
            attach_base_container_creds(r);
            r.container_id = Some("c-1".to_owned());
            r.subject_id = Some("u-2".to_owned());
            r.known_keks = HashMap::from([("ep-1".to_owned(), vec![1, 2, 3])]);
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
        let Err(err) = decode_remote_container_mutation_request(&bad_cm) else {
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
