//! An attachment is sealed for the folders of its document. One that got no new key when
//! its group did needs one first ([`super::step_left_out_folder_tests`]).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use zeroize::Zeroizing;

use crate::blobs::{PureRustBulkCrypto, SliceBlobSource};
use crate::test_support::{AttachmentTestFixture, TestRng, staged_pending_attachment};

use super::attachments::{
    AttachmentAccessMaterial, BlobEncryptionPlan, MultipartStageStatusWire,
    VerifiedDocumentBindVersion, prepare_blob_encryption,
};
use super::step_attach_stage::ActiveAttachmentUpload;
use super::step_attach_upload::{UploadPendingAttachmentsStep, UploadPhase};
use super::step_left_out_folder_tests::LeftOut;

const PAYLOAD: &[u8] = b"secret-attachment-body";

/// The upload of `payload`, for which the server has opened the stage `stg-1`.
pub(super) fn upload_in_progress(
    pending: PendingAttachmentRecord,
    payload: &[u8],
    plan: BlobEncryptionPlan,
    access: AttachmentAccessMaterial,
) -> ActiveAttachmentUpload {
    ActiveAttachmentUpload {
        pending,
        expected_binding_id: None,
        raw_plain: Zeroizing::new(payload.to_vec()),
        plaintext_sha256: plan.plaintext_sha256.clone(),
        content_key: Zeroizing::new([0x77_u8; 32]),
        stage: Some(MultipartStageStatusWire {
            stage_id: "stg-1".to_owned(),
            upload_id: "upl-1".to_owned(),
            organization_id: access.organization_id.clone(),
            byte_length: plan.encrypted_byte_length,
            sha256: plan.encrypted_sha256.clone(),
            completed: false,
            expires_at: "2026-04-08T00:00:00.000Z".to_owned(),
            uploaded_parts: Vec::new(),
            initial_part_grants: Vec::new(),
        }),
        plan,
        initial_ver: VerifiedDocumentBindVersion {
            document_version_vector: String::new(),
            processed_through_update_id: None,
        },
        prepared_first_parts: Vec::new(),
        last_encrypted_chunk: None,
        uploaded_by_num: Vec::new(),
        next_part_idx: 0,
        binding_id: None,
        staged_org_id: access.organization_id.clone(),
        access,
        access_refreshes: 0,
    }
}

/// Uploads an attachment of the document in the folder, from `phase` on. Returns the
/// first thing that the device wrote.
fn first_write(phase: impl FnOnce(UploadPhase) -> UploadPhase) -> String {
    let mut left_out = LeftOut::new();
    let (id, document) = left_out.document(&left_out.old);
    let blob_id = "11111111-1111-4111-8111-111111111111";
    let pending =
        staged_pending_attachment("local-1", "slot-1", "key-1", PAYLOAD, blob_id, "stg-1");
    upsert_pending_attachment(&mut left_out.team.here.storage, &pending).unwrap();

    let access = AttachmentTestFixture::new(&mut TestRng(0x21)).access("doc", "folder");
    let organization_id = &access.organization_id;
    let plan = prepare_blob_encryption(
        &PureRustBulkCrypto,
        organization_id,
        blob_id,
        1,
        &[0x77; 32],
        &[0x33; 12],
        &SliceBlobSource(PAYLOAD),
    )
    .unwrap();
    let uploaded = UploadPhase::StartBind {
        active: Box::new(upload_in_progress(pending, PAYLOAD, plan, access.clone())),
    };
    let mut step = UploadPendingAttachmentsStep::new("local-1".to_owned(), id, document, access);
    step.phase = phase(uploaded);

    let mut warmed = BTreeSet::new();
    // The server takes no attachment, which may end the upload with or without an error.
    let _ = left_out.run_machine(|deps, incoming| step.step(deps, incoming, &mut warmed));
    assert_eq!(left_out.team.opened_by_bob(&left_out.requests), 0);
    let writes = left_out.writes();
    writes.first().map_or("none", |(name, _)| *name).to_owned()
}

#[test]
fn an_upload_starts_after_the_folders_new_key() {
    assert_eq!(first_write(|_| UploadPhase::StartRound), "rekey");
}

/// The device may hear of the group's new key while the bytes are sent.
#[test]
fn an_uploaded_attachment_is_bound_after_the_folders_new_key() {
    assert_eq!(first_write(|uploaded| uploaded), "rekey");
}
