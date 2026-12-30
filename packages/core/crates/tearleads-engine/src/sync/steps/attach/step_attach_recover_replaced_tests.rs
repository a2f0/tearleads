//! The recovery of a file whose slot names another file by now: the restore that
//! follows puts the note's entry and the rows back.

use crate::crdt::document_shape::DocumentAttachment;

use super::*;
use crate::sync::steps::step_machine_attach_security_tests::seed_loro_doc;

/// Recovers `bytes`, which `label.pdf` had in the slot of the note.
pub(super) fn recovery_of_label(bytes: &[u8]) -> RecoverDetachedAttachmentsStepMachine {
    let slot = RecoverDetachedTargetSlot {
        slot_id: "slot-1".to_owned(),
        name: "label.pdf".to_owned(),
        mime_type: None,
        byte_length: u64::try_from(bytes.len()).unwrap(),
        content_sha256: hex_lower(&sha256_bytes(bytes)),
    };
    RecoverDetachedAttachmentsStepMachine::new("local-1", "doc-1", vec![slot])
}

#[test]
fn a_replaced_file_is_fetched_and_the_rows_of_the_newer_one_stay() {
    let mut h = RecoveryHarness::new(0x44);
    let old = b"the file before it was replaced";
    let (old_sha, new_sha) = (hex_lower(&sha256_bytes(old)), "d".repeat(64));
    seed_loro_doc(
        &mut h.db,
        "local-1",
        "doc-1",
        &[DocumentAttachment {
            slot_id: "slot-1".to_owned(),
            name: "label.pdf".to_owned(),
            mime_type: None,
            byte_length: 3,
            content_sha256: new_sha.clone(),
        }],
    );
    let newer = AttachmentBlobProjectionRecord {
        local_id: "local-1".to_owned(),
        slot_id: "slot-1".to_owned(),
        blob_id: Some("blob-new".to_owned()),
        storage_key: format!("blob-local-{new_sha}"),
        mime_type: None,
        byte_length: 3,
        content_sha256: new_sha,
        updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
        detached_at: None,
    };
    upsert_attachment_blob_projection(&mut h.db, &newer).unwrap();
    let old_key = format!("blob-local-{old_sha}");
    h.blobs.write_blob(&old_key, old).unwrap();
    let mut machine = recovery_of_label(old);

    let res = h
        .drive(&mut machine, |req| {
            panic!("unexpected request: {}", req.url)
        })
        .unwrap();

    assert_eq!(res.recovered[0].storage_key, old_key);
    assert_eq!(
        list_attachment_blob_projections(&mut h.db, "local-1").unwrap(),
        [newer]
    );
    assert_eq!(
        list_pending_attachments(&mut h.db, "local-1")
            .unwrap()
            .len(),
        0
    );
}

impl RecoveryHarness {
    pub(super) fn drive_with_blobs(
        &mut self,
        machine: &mut RecoverDetachedAttachmentsStepMachine,
        blobs_override: Option<&mut dyn BlobStorePort>,
        mut respond: impl FnMut(&HttpRequest) -> HttpResponse,
    ) -> Result<RecoverDetachedAttachmentsResult, crate::sync::SyncError> {
        let mut blobs_override = blobs_override;
        let mut incoming = None;
        for _ in 0..64 {
            let blobs: &mut dyn BlobStorePort = match blobs_override.as_deref_mut() {
                Some(b) => b,
                None => &mut self.blobs,
            };
            let mut deps = sec_deps(
                &mut self.exec,
                &mut self.db,
                Some(blobs),
                &mut self.rng,
                &mut self.held,
            );
            deps.env.api_origin = ORIGIN;
            match machine.step(&mut deps, incoming.take())? {
                SyncStepProgress::NeedHttp(req) => {
                    let known = self.person.as_ref().and_then(|it| it.introduce(&req));
                    incoming = Some(Ok(known.unwrap_or_else(|| respond(&req))));
                }
                SyncStepProgress::Done(res) => return Ok(res),
            }
        }
        panic!("RecoverDetachedAttachmentsStepMachine did not finish within 64 HTTP steps");
    }
}

#[test]
fn remote_recovery_aborts_with_storage_full_instead_of_skipping_candidate() {
    let mut h = RecoveryHarness::new(0x45);
    let target = b"authentic detached target!!";
    let blob_id = "55555555-5555-4555-8555-555555555599";
    let (summary, encrypted, enc_sha) = h.make_candidate(
        blob_id,
        "bind-full",
        "slot-1",
        target,
        "2026-04-07T00:00:01.000000Z",
    );
    let mut machine = recovery_of_label(target);
    let mut full_blobs = crate::test_support::StorageFullBlobStore {
        inner: MemoryBlobStore::new(),
        remaining_writes: 0,
    };
    let err = h
        .drive_with_blobs(&mut machine, Some(&mut full_blobs), |req| {
            if req.url.contains("/attachments/recoverable?") {
                sec_json_resp(200, &json!({ "attachments": [summary] }))
            } else if req.url.ends_with("/download") {
                sec_json_resp(
                    200,
                    &json!({
                        "blobId": blob_id,
                        "byteLength": encrypted.len(),
                        "sha256": enc_sha,
                        "source": { "kind": "api" },
                    }),
                )
            } else if req.url.ends_with("/bytes") {
                raw_resp(200, encrypted.clone())
            } else {
                panic!("unexpected URL: {}", req.url);
            }
        })
        .unwrap_err();
    assert!(err.is_storage_full(), "expected StorageFull, got {err:?}");
}
