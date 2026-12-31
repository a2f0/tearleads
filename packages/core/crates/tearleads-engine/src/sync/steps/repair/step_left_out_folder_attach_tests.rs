//! An attachment is sealed for the folders of its document. One whose key is outdated gets
//! a new one first, once in each pass.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, StagedAttachmentUpload, list_pending_attachments,
    upsert_pending_attachment,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT};
use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::crdt::document_shape::DocumentAttachment;
use crate::sync::tests::sync_container_stale_projection_helpers::folder_plan_in;
use crate::sync::tests::sync_container_test_helpers::{
    SplitMixRng, authed_mock_client, make_root_plan,
};
use crate::test_support::{AttachmentTestFixture, TestRng, staged_pending_attachment};

use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentAccessMaterial, BlobEncryptionPlan, MultipartStageStatusWire,
    VerifiedDocumentBindVersion, prepare_blob_encryption,
};
use crate::sync::hex_lower;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_attach::execute_attachment_sync;
use crate::sync::steps::attach::step_attach_stage::{ActiveAttachmentUpload, UploadKind};
use crate::sync::steps::attach::step_attach_upload::{UploadPendingAttachmentsStep, UploadPhase};
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::repair::step_left_out_folder_fixtures::{FOLDER, LeftOut};
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{CLOCK, Team};
use crate::sync::steps::step_machine_attach_security_tests::seed_settled_doc;
use crate::sync::steps::step_machine_repair_tests::seed_queued_doc;

const PAYLOAD: &[u8] = b"secret-attachment-body";
const BLOB: &str = "11111111-1111-4111-8111-111111111111";

/// The upload of `payload`, for which the server has opened the stage `stg-1`.
pub(in crate::sync) fn upload_in_progress(
    pending: PendingAttachmentRecord,
    payload: &[u8],
    plan: BlobEncryptionPlan,
    access: AttachmentAccessMaterial,
) -> ActiveAttachmentUpload {
    ActiveAttachmentUpload {
        pending,
        kind: UploadKind::Pending(None),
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

/// The document in the folder has a file that still has to be sent.
pub(in crate::sync) fn with_a_file(left_out: &mut LeftOut, upload: Option<StagedAttachmentUpload>) {
    let (id, _) = left_out.document(&left_out.old);
    let storage = &mut left_out.team.here.storage;
    let file = DocumentAttachment {
        slot_id: "slot-1".to_owned(),
        name: "secret.bin".to_owned(),
        mime_type: None,
        byte_length: PAYLOAD.len() as u64,
        content_sha256: hex_lower(&sha256_bytes(PAYLOAD)),
    };
    seed_settled_doc(storage, "documents", "local-1", &id, &[file]);
    let mut pending =
        staged_pending_attachment("local-1", "slot-1", "key-1", PAYLOAD, BLOB, "stg-1");
    pending.upload = upload;
    upsert_pending_attachment(storage, &pending).unwrap();
}

/// One pass of the lane for the file of [`with_a_file`].
pub(in crate::sync) fn sync_the_file(left_out: &mut LeftOut) -> Result<(), SyncError> {
    let mut blobs = MemoryBlobStore::new();
    blobs.write_blob("key-1", PAYLOAD).unwrap();
    let (id, _) = left_out.document(&left_out.old);
    let mut rng = left_out.rng();
    left_out.run(|team, http| {
        let mut client = authed_mock_client(http, &CLOCK);
        let mut held = HeldProjectionCitations::default();
        let mut ports = crate::sync::transport::coordinator_types::SyncLanePorts::new(
            &mut team.here.storage,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        );
        execute_attachment_sync(
            &mut team.lane,
            &mut ports,
            &mut blobs,
            crate::sync::transport::coordinator_types::AttachmentSyncTarget::new(
                "local-1", &id, SIGNED_AT,
            ),
        )
    })
}

pub(in crate::sync) fn files_to_send(left_out: &mut LeftOut) -> usize {
    let storage = &mut left_out.team.here.storage;
    list_pending_attachments(storage, "local-1").unwrap().len()
}

#[test]
fn an_upload_starts_after_the_folders_new_key() {
    let mut left_out = LeftOut::new();
    with_a_file(&mut left_out, None);
    let ended = sync_the_file(&mut left_out);
    let writes = left_out.writes();
    let names: Vec<&str> = writes.iter().map(|(name, _)| *name).collect();
    assert_eq!(names, ["rekey", "multipart"], "{ended:?}");
    assert!(ended.is_err(), "the server takes no file");
    assert_eq!(left_out.team.opened_by_bob(&left_out.requests), 0);
    assert_eq!(files_to_send(&mut left_out), 1);
}

/// The device may hear of the group's new key while the bytes are sent. The next pass
/// gives the folder its new key.
#[test]
fn an_uploaded_file_is_not_bound_under_the_folders_old_key() {
    let mut left_out = LeftOut::new();
    let (id, document) = left_out.document(&left_out.old);
    let pending = staged_pending_attachment("local-1", "slot-1", "key-1", PAYLOAD, BLOB, "stg-1");
    with_a_file(&mut left_out, pending.upload.clone());
    let access = AttachmentTestFixture::new(&mut TestRng(0x21)).access("doc", "folder");
    let plan = prepare_blob_encryption(
        &PureRustBulkCrypto,
        &access.organization_id,
        BLOB,
        1,
        &[0x77; 32],
        &[0x33; 12],
        &SliceBlobSource(PAYLOAD),
    )
    .unwrap();
    let uploaded = upload_in_progress(pending, PAYLOAD, plan, access.clone());
    let mut step = UploadPendingAttachmentsStep::new("local-1".to_owned(), id, document, access);
    step.phase = UploadPhase::StartBind {
        active: Box::new(uploaded),
    };
    let mut warmed = StringSet::new();
    let refused = left_out.run_machine(|deps, incoming| step.step(deps, incoming, &mut warmed));
    assert_outdated(&refused.map(drop));
    left_out.assert_nothing_written();
    assert_eq!(files_to_send(&mut left_out), 1);

    let _ = sync_the_file(&mut left_out);
    assert_eq!(left_out.renewed(), [FOLDER]);
    assert_eq!(left_out.team.opened_by_bob(&left_out.requests), 0);
}

fn assert_outdated(refused: &Result<(), SyncError>) {
    assert!(
        matches!(refused, Err(SyncError::ContainerKekRepairRequired { container_id }) if container_id == FOLDER),
        "{refused:?}"
    );
}

/// The server has a newer key for the folder above each time it is asked for the
/// document. Nothing is sealed, and nothing that waits for it is lost.
#[test]
fn a_folder_that_is_outdated_every_time_gets_one_key_a_pass() {
    for is_file in [true, false] {
        let team = Team::new();
        let top = make_root_plan(&mut TestRng(5), ORG, "ctr-top", &team.alice).writer_projection;
        let made = folder_plan_in(&mut SplitMixRng(8), &top, FOLDER, &team.alice);
        let folders = vec![top, made.writer_projection.clone()];
        let mut left_out = LeftOut::of(team, made, folders);
        left_out.is_restless = true;
        let (id, _) = left_out.document(&left_out.old);
        if is_file {
            with_a_file(&mut left_out, None);
        } else {
            let update_id = "11111111-2222-4333-8444-555555555501";
            seed_queued_doc(&mut left_out.team.here.storage, "local-1", &id, update_id);
        }
        for pass in 0..3 {
            let refused = if is_file {
                sync_the_file(&mut left_out)
            } else {
                let mut machine = DocumentSyncStepMachine::new("documents", "local-1", &id);
                left_out
                    .run_machine(|deps, incoming| machine.step(deps, incoming))
                    .map(drop)
            };
            assert_outdated(&refused);
            assert_eq!(left_out.renewed(), [FOLDER], "pass {pass}, file {is_file}");
            assert_eq!(left_out.writes().len(), 1, "pass {pass}, file {is_file}");
            let requests = left_out.requests.len();
            assert!(requests <= 5, "pass {pass}, file {is_file}: {requests}");
            let storage = &mut left_out.team.here.storage;
            let waiting = if is_file {
                files_to_send(&mut left_out)
            } else {
                list_queued_history_updates(storage, "documents", "local-1")
                    .unwrap()
                    .len()
            };
            assert_eq!(waiting, 1, "pass {pass}, file {is_file}");
        }
    }
}
