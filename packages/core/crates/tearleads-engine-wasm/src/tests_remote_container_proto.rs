//! Field-level and negative decoder assertions for typed
//! `RemoteContainerMutationRequest` (all 7 operations).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;

use tearleads_proto::engine::v1::{
    RemoteContainerMutationOperation, RemoteContainerMutationRequest,
    RemoteDetachedAttachmentTarget, RemoteInitialGroupGrant, RemoteKekKeyringEntry,
    RemoteShareRecipient, RemoteShareRecipientKind, SyncAuthorCredentials, SyncCallerUnwrapKeys,
    SyncGroupPrincipalPolicy, SyncTrustedSignerPublicKey, SyncUserEncryptionTarget,
};
use tearleads_proto::v1::ErrorCode;

use crate::commands_remote_containers_parse::{ContainerMutationOp, OwnedShareRecipient};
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

#[test]
fn container_mutation_decoder_preserves_create_share_and_move_fields() {
    let create = decode_remote_container_mutation_request(&cm_req(
        RemoteContainerMutationOperation::Create,
        |r| {
            attach_base_container_creds(r);
            r.parent_projection_json = Some(r#"{"id":"root"}"#.to_owned());
            r.container_id = Some("c-new".to_owned());
            r.metadata_document_id = Some("doc-meta".to_owned());
            r.system_slot = Some("contacts".to_owned());
            r.initial_group_grants = vec![RemoteInitialGroupGrant {
                principal_id: "grp-1".to_owned(),
                access_level: "admin".to_owned(),
            }];
        },
    ))
    .unwrap();
    let DecodedRemoteContainerMutation::Mutation(spec) = create else {
        panic!("expected create mutation");
    };
    assert_eq!(spec.known_keks.get("ep-1").map(|k| k[0]), Some(0xaa));
    assert!(matches!(
        spec.op,
        ContainerMutationOp::Create {
            container_id: Some(ref cid),
            system_slot: Some(ref slot),
            ref initial_group_grants,
            ..
        } if cid == "c-new" && slot == "contacts" && initial_group_grants.len() == 1
    ));

    let share = decode_remote_container_mutation_request(&cm_req(
        RemoteContainerMutationOperation::Share,
        |r| {
            attach_base_container_creds(r);
            r.container_id = Some("c-1".to_owned());
            r.projection_json = Some("{}".to_owned());
            r.recipient = Some(RemoteShareRecipient {
                kind: RemoteShareRecipientKind::Group.into(),
                subject_id: "grp-1".to_owned(),
                access_level: "read".to_owned(),
            });
            r.read_model_cursor = Some("cur-9".to_owned());
        },
    ))
    .unwrap();
    assert!(matches!(
        share,
        DecodedRemoteContainerMutation::Mutation(ref s)
            if matches!(
                s.op,
                ContainerMutationOp::Share {
                    recipient: OwnedShareRecipient::Group { ref principal_id, ref access_level },
                    read_model_cursor: Some(ref c),
                    ..
                } if principal_id == "grp-1" && access_level == "read" && c == "cur-9"
            )
    ));

    let mv = decode_remote_container_mutation_request(&cm_req(
        RemoteContainerMutationOperation::Move,
        |r| {
            attach_base_container_creds(r);
            r.container_id = Some("c-1".to_owned());
            r.destination_parent_id = Some("c-dest".to_owned());
            r.adopt_applied_move = true;
        },
    ))
    .unwrap();
    assert!(matches!(
        mv,
        DecodedRemoteContainerMutation::Mutation(ref s)
            if matches!(s.op, ContainerMutationOp::Move { adopt_applied_move: true, .. })
    ));
}

#[test]
fn container_mutation_decoder_preserves_rekey_revoke_verify_and_recover_fields() {
    let rekey_empty_override = decode_remote_container_mutation_request(&cm_req(
        RemoteContainerMutationOperation::Rekey,
        |r| {
            attach_base_container_creds(r);
            r.projection_json = Some("{}".to_owned());
            r.has_keyring_entries_override = true;
        },
    ))
    .unwrap();
    assert!(matches!(
        rekey_empty_override,
        DecodedRemoteContainerMutation::Mutation(ref s)
            if matches!(
                s.op,
                ContainerMutationOp::Rekey {
                    keyring_entries_override: Some(ref list),
                    ..
                } if list.is_empty()
            )
    ));

    let rekey_with_entry = decode_remote_container_mutation_request(&cm_req(
        RemoteContainerMutationOperation::Rekey,
        |r| {
            attach_base_container_creds(r);
            r.projection_json = Some("{}".to_owned());
            r.keyring_entries_override = vec![RemoteKekKeyringEntry {
                container_key_epoch_id: "ep-old".to_owned(),
                key_material: vec![0xbb; 32],
            }];
        },
    ))
    .unwrap();
    assert!(matches!(
        rekey_with_entry,
        DecodedRemoteContainerMutation::Mutation(ref s)
            if matches!(
                s.op,
                ContainerMutationOp::Rekey {
                    keyring_entries_override: Some(ref list),
                    ..
                } if list.len() == 1 && list[0].key_material[0] == 0xbb
            )
    ));

    let revoke = decode_remote_container_mutation_request(&cm_req(
        RemoteContainerMutationOperation::Revoke,
        |r| {
            attach_base_container_creds(r);
            r.projection_json = Some("{}".to_owned());
            r.subject_type = Some("user".to_owned());
            r.subject_id = Some("u-2".to_owned());
        },
    ))
    .unwrap();
    assert!(matches!(
        revoke,
        DecodedRemoteContainerMutation::Mutation(ref s)
            if matches!(
                s.op,
                ContainerMutationOp::Revoke { ref subject_type, ref subject_id, .. }
                    if subject_type == "user" && subject_id == "u-2"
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
    let mut enrolled_author = sample_author();
    enrolled_author.use_enrolled_device_signer = true;
    for bad_cm in [
        RemoteContainerMutationRequest::default(),
        cm_req(RemoteContainerMutationOperation::Create, |r| {
            r.author = Some(enrolled_author);
            r.parent_projection_json = Some("{}".to_owned());
        }),
        cm_req(
            RemoteContainerMutationOperation::Move,
            attach_base_container_creds,
        ),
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
        cm_req(RemoteContainerMutationOperation::Rekey, |r| {
            attach_base_container_creds(r);
            r.projection_json = Some("{}".to_owned());
            r.keyring_entries_override = vec![RemoteKekKeyringEntry {
                container_key_epoch_id: "ep-1".to_owned(),
                key_material: vec![1, 2, 3],
            }];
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
