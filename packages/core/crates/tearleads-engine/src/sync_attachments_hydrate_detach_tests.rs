#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::sync::attachments::{
    AttachmentEventSignInput, BlobContentKeyTargetRef, BlobWriteHeaderSignInput,
    DocumentAttachmentSlotIntent, HydrateAttachmentsInput, compute_blob_access_manifest_hash,
    compute_blob_target_hash, hydrate_document_attachments, prepare_blob_encryption,
    reconcile_removed_attachment_slots, sign_blob_attachment_bind_event,
    sign_blob_attachment_write_header, wrap_blob_content_key_targets,
};
use crate::sync::document_sync_wire::{DocumentWriteAuthorizationEvidence, WriterKeyIdentity};
use crate::sync::hex_lower;
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{
    AttachmentTestFixture, FixedClock, TempTestDir, TestRng, open_chacha_db, raw_resp,
};

#[test]
#[allow(clippy::too_many_lines)]
fn hydrate_verifies_decrypts_flags_empty_mismatch_and_protects_held_copy() {
    let dir = TempTestDir::new("att-hydrate-intent");
    let mut db = open_chacha_db(&dir, "att.db", 0x44);
    let mut rng = TestRng(0x55);
    let fx = AttachmentTestFixture::new(&mut rng);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);

    let blob_id = "44444444-4444-4444-8444-444444444444";
    let doc_manifest = "a".repeat(64);
    let doc_target = "c".repeat(64);
    let ctr_mh = "b".repeat(64);
    let plaintext = b"verified decrypted attachment payload bytes";
    let actual_sha = hex_lower(&sha256_bytes(plaintext));
    let content_key = [0x99_u8; 32];
    let nonce_seed = [0x44_u8; 12];
    let source = SliceBlobSource(plaintext);
    let plan = prepare_blob_encryption(
        &crypto,
        "org-1",
        blob_id,
        1,
        &content_key,
        &nonce_seed,
        &source,
    )
    .unwrap();
    let encrypted = plan.encrypt_transport_part(&crypto, &source, 0).unwrap();

    let targets = vec![BlobContentKeyTargetRef {
        binding_id: "bind-h-1".to_owned(),
        document_id: "doc-h-1".to_owned(),
        container_id: "ctr-1".to_owned(),
        container_manifest_hash: ctr_mh.clone(),
        container_key_epoch_id: "cke-1".to_owned(),
        container_key_epoch: 1,
    }];
    let target_hash = compute_blob_target_hash(&targets).unwrap();
    let blob_mh = compute_blob_access_manifest_hash(&json!({
        "version": 1,
        "blobId": blob_id,
        "organizationId": "org-1",
        "activeBindingIds": ["bind-h-1"],
        "documentManifestHashes": [doc_manifest],
        "linkedContainerManifestHashes": [ctr_mh],
        "linkedContainerKeyEpochIds": ["cke-1"],
        "blobKeyTargetHash": target_hash,
    }))
    .unwrap();
    let mut pks = BTreeMap::new();
    pks.insert("cke-1".to_owned(), fx.kem_pk.clone());
    let wrapped =
        wrap_blob_content_key_targets(&mut rng, blob_id, 1, &content_key, &targets, &pks).unwrap();
    let bind_ev = sign_blob_attachment_bind_event(
        &mut rng,
        &fx.signer(),
        &AttachmentEventSignInput {
            event_id: "ev-h-1",
            organization_id: "org-1",
            binding_id: "bind-h-1",
            blob_id,
            document_id: "doc-h-1",
            slot_id: "slot-1",
            document_manifest_hash: &doc_manifest,
            authorizing_container_manifest_hashes: std::slice::from_ref(&ctr_mh),
            signed_at: "2026-04-01T00:00:00.000Z",
        },
        None,
    )
    .unwrap();
    let hdr = sign_blob_attachment_write_header(
        &mut rng,
        &fx.signer(),
        &BlobWriteHeaderSignInput {
            organization_id: "org-1",
            blob_id,
            blob_access_manifest_hash: &blob_mh,
            content_key_epoch: 1,
            target_hash: &target_hash,
            nonce_domain_hash: &plan.nonce_domain_hash,
            metadata_hash: &plan.metadata_hash,
            encrypted_sha256: &plan.encrypted_sha256,
            authorizing_container_manifest_hashes: std::slice::from_ref(&ctr_mh),
            signed_at: "2026-04-01T00:00:00.000Z",
        },
    )
    .unwrap();

    // Exercises writeAuthorization.targets refill when blobKeyTargetHash matches.
    let summary_json = json!([{
        "bindingId": "bind-h-1",
        "blobId": blob_id,
        "slotId": "slot-1",
        "previousBindingId": Value::Null,
        "documentManifestHash": doc_manifest,
        "bindingEvent": {
            "event": bind_ev.event_json,
            "body": bind_ev.body_json,
            "eventHash": bind_ev.event_hash,
        },
        "writeHeader": hdr.header_json,
        "blobKekTargets": {
            "blobId": blob_id,
            "organizationId": "org-1",
            "activeBindingIds": ["bind-h-1"],
            "documentManifestHashes": [doc_manifest],
            "linkedContainerManifestHashes": [ctr_mh],
            "linkedContainerKeyEpochIds": ["cke-1"],
            "targets": targets.iter().map(BlobContentKeyTargetRef::to_json).collect::<Vec<_>>(),
            "blobKeyTargetHash": target_hash,
            "blobAccessManifestHash": blob_mh,
        },
        "writeAuthorization": {
            "blobId": blob_id,
            "organizationId": "org-1",
            "activeBindingIds": ["bind-h-1"],
            "documentManifestHashes": [doc_manifest],
            "linkedContainerManifestHashes": [ctr_mh],
            "linkedContainerKeyEpochIds": ["cke-1"],
            "blobKeyTargetHash": target_hash,
            "blobAccessManifestHash": blob_mh,
        },
        "contentKeyBundle": {
            "contentKeyEpoch": 1,
            "targetHash": target_hash,
            "targets": wrapped,
        },
    }]);

    let doc_auth = DocumentWriteAuthorizationEvidence::single_direct_container(
        "doc-h-1",
        "org-1",
        &doc_manifest,
        &doc_target,
        "ctr-1",
        &ctr_mh,
        &[json!({
            "subjectType": "user",
            "subjectId": "user-test",
            "accessLevel": "write",
        })],
        false,
    );
    let mut signer_pks = BTreeMap::new();
    signer_pks.insert(
        WriterKeyIdentity {
            writer_user_id: "user-test".to_owned(),
            writer_device_id: "dev-test".to_owned(),
            writer_key_fingerprint: fx.dsa_fp.clone(),
        },
        fx.dsa_pk.clone(),
    );
    let mut keks = BTreeMap::new();
    keks.insert("cke-1".to_owned(), Zeroizing::new(fx.container_kek));

    // 1. Empty slot with matching intent hydrates via signed-url (no Bearer on signed URL!).
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &summary_json),
        json_resp(
            200,
            &json!({
                "blobId": blob_id,
                "byteLength": plan.encrypted_byte_length,
                "sha256": plan.encrypted_sha256,
                "source": {
                    "kind": "signed-url",
                    "url": "https://r2-download.example/blob-1?sig=xyz",
                    "expiresAt": "2026-04-01T01:00:00.000Z",
                },
            }),
        ),
        raw_resp(200, encrypted.clone()),
    ]);
    let mut client = authed_client(&mut http, &clock);
    let mut store = MemoryBlobStore::new();
    let mut rejected = BTreeSet::new();
    let res = hydrate_document_attachments(
        &mut db,
        &mut client,
        &mut store,
        &crypto,
        HydrateAttachmentsInput {
            local_id: "loc-h-1",
            document_id: "doc-h-1",
            organization_id: "org-1",
            slots: &[DocumentAttachmentSlotIntent {
                slot_id: "slot-1".to_owned(),
                mime_type: Some("text/plain".to_owned()),
                content_sha256: actual_sha,
                max_encrypted_bytes: None,
            }],
            held_slots: &BTreeMap::new(),
            document_authorization: &doc_auth,
            signer_public_keys: &signer_pks,
            container_keks_by_epoch_id: &keks,
            rejected_served_bindings: &mut rejected,
            now_iso: "2026-04-01T00:00:10.000Z",
        },
    )
    .unwrap();
    assert_eq!(res.len(), 1);
    assert!(!res[0].intent_mismatch);
    assert_eq!(
        store.read_blob(&res[0].storage_key).unwrap().unwrap(),
        plaintext
    );
    assert!(
        !http.seen[2]
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("authorization")),
        "Bearer token leaked on signed-url download!"
    );

    let api_desc = json!({
        "blobId": blob_id,
        "byteLength": plan.encrypted_byte_length,
        "sha256": plan.encrypted_sha256,
        "source": { "kind": "api" },
    });

    // 2. Empty slot with mismatched intent writes bytes and sets intent_mismatch == true.
    let mut http_empty_mis = ScriptedHttp::new(vec![
        json_resp(200, &summary_json),
        json_resp(200, &api_desc),
        raw_resp(200, encrypted.clone()),
    ]);
    let mut client_em = authed_client(&mut http_empty_mis, &clock);
    let res_em = hydrate_document_attachments(
        &mut db,
        &mut client_em,
        &mut store,
        &crypto,
        HydrateAttachmentsInput {
            local_id: "loc-h-1",
            document_id: "doc-h-1",
            organization_id: "org-1",
            slots: &[DocumentAttachmentSlotIntent {
                slot_id: "slot-1".to_owned(),
                mime_type: Some("text/plain".to_owned()),
                content_sha256: "e".repeat(64),
                max_encrypted_bytes: None,
            }],
            held_slots: &BTreeMap::new(),
            document_authorization: &doc_auth,
            signer_public_keys: &signer_pks,
            container_keks_by_epoch_id: &keks,
            rejected_served_bindings: &mut rejected,
            now_iso: "2026-04-01T00:00:11.000Z",
        },
    )
    .unwrap();
    assert_eq!(res_em.len(), 1);
    assert!(res_em[0].intent_mismatch);

    // 3. HELD slot with differing intent MUST protect held bytes and record rejected binding.
    let mut held_slots = BTreeMap::new();
    store
        .write_blob("blob/held-good", b"locally held canonical copy")
        .unwrap();
    held_slots.insert(
        "slot-1".to_owned(),
        ("blob/held-good".to_owned(), Some("other-blob".to_owned())),
    );
    let mut http2 = ScriptedHttp::new(vec![
        json_resp(200, &summary_json),
        json_resp(200, &api_desc),
        raw_resp(200, encrypted),
    ]);
    let mut client2 = authed_client(&mut http2, &clock);
    let res2 = hydrate_document_attachments(
        &mut db,
        &mut client2,
        &mut store,
        &crypto,
        HydrateAttachmentsInput {
            local_id: "loc-h-1",
            document_id: "doc-h-1",
            organization_id: "org-1",
            slots: &[DocumentAttachmentSlotIntent {
                slot_id: "slot-1".to_owned(),
                mime_type: Some("text/plain".to_owned()),
                content_sha256: "f".repeat(64),
                max_encrypted_bytes: None,
            }],
            held_slots: &held_slots,
            document_authorization: &doc_auth,
            signer_public_keys: &signer_pks,
            container_keks_by_epoch_id: &keks,
            rejected_served_bindings: &mut rejected,
            now_iso: "2026-04-01T00:00:12.000Z",
        },
    )
    .unwrap();
    assert_eq!(res2.len(), 0);
    assert_eq!(
        store.read_blob("blob/held-good").unwrap().unwrap(),
        b"locally held canonical copy"
    );
    assert!(rejected.contains(&("slot-1".to_owned(), "bind-h-1".to_owned(), "f".repeat(64),)));

    // 4. Replacing a held slot with a matching new blob deletes the orphaned old blob.
    let mut http3 = ScriptedHttp::new(vec![
        json_resp(200, &summary_json),
        json_resp(200, &api_desc),
        raw_resp(
            200,
            plan.encrypt_transport_part(&crypto, &source, 0).unwrap(),
        ),
    ]);
    let mut client3 = authed_client(&mut http3, &clock);
    let res3 = hydrate_document_attachments(
        &mut db,
        &mut client3,
        &mut store,
        &crypto,
        HydrateAttachmentsInput {
            local_id: "loc-h-1",
            document_id: "doc-h-1",
            organization_id: "org-1",
            slots: &[DocumentAttachmentSlotIntent {
                slot_id: "slot-1".to_owned(),
                mime_type: Some("text/plain".to_owned()),
                content_sha256: hex_lower(&sha256_bytes(plaintext)),
                max_encrypted_bytes: None,
            }],
            held_slots: &held_slots,
            document_authorization: &doc_auth,
            signer_public_keys: &signer_pks,
            container_keks_by_epoch_id: &keks,
            rejected_served_bindings: &mut rejected,
            now_iso: "2026-04-01T00:00:13.000Z",
        },
    )
    .unwrap();
    assert_eq!(res3.len(), 1);
    assert!(store.read_blob("blob/held-good").unwrap().is_none());
}

#[test]
fn removed_slot_detach_handles_settled_stale_retry_and_document_changed_refusal() {
    let mut rng = TestRng(0x77);
    let fx = AttachmentTestFixture::new(&mut rng);
    let clock = FixedClock(1_765_000_000_000);
    let doc_manifest = "a".repeat(64);
    let ctr_mh = "b".repeat(64);

    let list_json = json!([{
        "bindingId": "bind-det-1",
        "blobId": "55555555-5555-4555-8555-555555555555",
        "slotId": "slot-live",
        "previousBindingId": Value::Null,
        "documentManifestHash": doc_manifest,
        "bindingEvent": {},
        "writeHeader": {},
        "blobKekTargets": { "blobKeyTargetHash": "1".repeat(64), "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": "1".repeat(64) },
        "contentKeyBundle": { "contentKeyEpoch": 1, "targets": [] },
    }, {
        "bindingId": "bind-det-2",
        "blobId": "66666666-6666-4666-8666-666666666666",
        "slotId": "slot-refused",
        "previousBindingId": Value::Null,
        "documentManifestHash": doc_manifest,
        "bindingEvent": {},
        "writeHeader": {},
        "blobKekTargets": { "blobKeyTargetHash": "1".repeat(64), "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": "1".repeat(64) },
        "contentKeyBundle": { "contentKeyEpoch": 1, "targets": [] },
    }]);

    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &list_json),
        json_resp(
            409,
            &json!({ "code": "attachment_access_state_stale", "error": "stale" }),
        ),
        json_resp(
            200,
            &json!({
                "bindingId": "bind-det-1",
                "blobId": "55555555-5555-4555-8555-555555555555",
                "documentId": "doc-det-1",
                "slotId": "slot-live",
                "detached": true,
            }),
        ),
        json_resp(
            409,
            &json!({ "code": "attachment_document_changed", "error": "doc advanced" }),
        ),
    ]);
    let mut client = authed_client(&mut http, &clock);
    let mut states = BTreeMap::new();
    states.insert("slot-absent".to_owned(), RemovedSlotDetachState::Seen);
    states.insert("slot-live".to_owned(), RemovedSlotDetachState::Seen);
    states.insert("slot-refused".to_owned(), RemovedSlotDetachState::Seen);

    let access_v1 = fx.access(&doc_manifest, &ctr_mh);
    let access_v2 = fx.access(&"2".repeat(64), &"c".repeat(64));
    let report = reconcile_removed_attachment_slots(
        &mut client,
        &mut rng,
        "doc-det-1",
        "vv-10",
        None,
        &mut states,
        &fx.signer(),
        access_v1,
        "2026-04-01T00:00:20.000Z",
        |_c| Ok(access_v2.clone()),
    )
    .unwrap();

    assert!(report.settled_slot_ids.contains(&"slot-absent".to_owned()));
    assert!(report.settled_slot_ids.contains(&"slot-live".to_owned()));
    assert_eq!(report.document_changed_slot_ids, vec!["slot-refused"]);
    assert_eq!(
        states.get("slot-absent"),
        Some(&RemovedSlotDetachState::None)
    );
    assert_eq!(states.get("slot-live"), Some(&RemovedSlotDetachState::None));
    assert!(matches!(
        states.get("slot-refused"),
        Some(RemovedSlotDetachState::Refused { binding_id, version_vector })
            if binding_id == "bind-det-2" && version_vector == "vv-10"
    ));
}

#[test]
fn multi_chunk_over_5mib_encrypt_parts_and_decrypt_round_trip() {
    use crate::sync::attachments::decrypt_blob_v2_bytes;
    use crate::sync::crypto_blobs::BLOB_CHUNK_SIZE_BYTES;

    let crypto = PureRustBulkCrypto;
    let blob_id = "77777777-7777-4777-8777-777777777777";
    let key = [0x3b_u8; 32];
    let nonce = [0x1c_u8; 12];
    let total_plain = BLOB_CHUNK_SIZE_BYTES + 123;
    let mut plaintext = vec![0xab_u8; total_plain];
    plaintext[0] = 0x11;
    plaintext[BLOB_CHUNK_SIZE_BYTES] = 0x99;
    plaintext[total_plain - 1] = 0xee;

    let src = SliceBlobSource(&plaintext);
    let plan = prepare_blob_encryption(&crypto, "org-1", blob_id, 1, &key, &nonce, &src).unwrap();
    assert_eq!(plan.chunk_count, 2);
    assert_eq!(plan.layout.part_count, 2);
    let p0 = plan.encrypt_transport_part(&crypto, &src, 0).unwrap();
    let p1 = plan.encrypt_transport_part(&crypto, &src, 1).unwrap();
    assert_eq!(p0.len(), plan.layout.transport_part_size);
    let mut assembled = Vec::with_capacity(p0.len() + p1.len());
    assembled.extend_from_slice(&p0);
    assembled.extend_from_slice(&p1);
    assert_eq!(assembled.len() as u64, plan.encrypted_byte_length);
    assert_eq!(hex_lower(&sha256_bytes(&assembled)), plan.encrypted_sha256);
    let decrypted = decrypt_blob_v2_bytes(&crypto, &key, "org-1", blob_id, 1, &assembled).unwrap();
    assert_eq!(decrypted.as_slice(), plaintext.as_slice());
}
