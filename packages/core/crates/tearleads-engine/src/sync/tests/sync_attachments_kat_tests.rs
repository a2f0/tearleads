#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use crate::blobs::{PureRustBulkCrypto, SliceBlobSource};
use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentBindingVerifyInput, AttachmentEventSignInput, AttachmentEventSigner,
    BlobAccessManifestInput, BlobContentKeyTargetRef, BlobWriteHeaderSignInput,
    EncryptedUploadPartsLayout,
};
use crate::sync::attachments::{
    compute_blob_access_manifest_hash, compute_blob_target_hash, decrypt_blob_v2_bytes,
    parse_blob_v2_envelope, parse_blob_wrapped_key_targets, prepare_blob_encryption,
    sign_blob_attachment_bind_event, sign_blob_attachment_detach_event,
    sign_blob_attachment_write_header, unwrap_blob_content_key_from_targets,
    verify_attachment_binding_and_write_header, wrap_blob_content_key_targets,
};
use crate::sync::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::document_sync_wire::{
    DocumentWriteAuthorizationEvidence, WriterKeyIdentity, WriterKeyMap,
};
use crate::sync::hex_lower;
use crate::sync::ids::{BlobId, DocumentId, OrganizationId};
use crate::test_support::TestRng;

// Ground-truth TypeScript KAT vectors generated directly via `packages/client-sdk`
// & `packages/crypto` (`prepareBlobEncryption` + `computeBlobTargetHash` +
// `computeBlobAccessManifestHash` + `buildAttachmentEventBodyHash`).
const TS_KAT_BLOB_ID: &str = "11111111-1111-4111-8111-111111111111";
const TS_KAT_ORG_ID: &str = "org-kat-1";
const TS_KAT_DOC_ID: &str = "doc-kat-1";
const TS_KAT_BINDING_ID: &str = "bind-kat-1";
const TS_KAT_SLOT_ID: &str = "slot-kat-1";
const TS_KAT_CONTAINER_ID: &str = "ctr-kat-1";
const TS_KAT_KEY_EPOCH_ID: &str = "cke-kat-1";
const TS_KAT_PLAINTEXT: &[u8] = b"hello tearleads attachment kat payload 1234567890";
const TS_KAT_PLAINTEXT_SHA256: &str =
    "81ed6416949f94d35bf82704f0cfc7b57c2494aa7473b8e561da9efeff32f152";
const TS_KAT_ENCRYPTED_SHA256: &str =
    "b392941671d00c8c6beda541a2b5924133b3386f02fadb6136e6666f53b767c3";
const TS_KAT_METADATA_HASH: &str =
    "56ee8a3050d474a8859f9d1cb79c5853d6eaf9075b0160e07a7ad07adfe9ea98";
const TS_KAT_NONCE_DOMAIN_HASH: &str =
    "92eed74f9a743f59d4b218061dd8273bea300c609ec89affacf398afd838aaf6";
const TS_KAT_PART1_HEX: &str = "746561726c656164732e626c6f622e62797465732e7632000001d37b22626c6f624964223a2231313131313131312d313131312d343131312d383131312d313131313131313131313131222c22627974654c656e677468223a34392c226368756e6b436f756e74223a312c226368756e6b53697a65223a353234323838302c22636f6e74656e744b657945706f6368223a322c22636f6e74656e745265636f72644964223a2231313131313131312d313131312d343131312d383131312d313131313131313131313131222c22656e6372797074696f6e5375697465223a226165732d3235362d67636d2d686b64662d7368613235362d7265636f72642d6b6579222c22666f726d6174223a22746561726c656164732e626c6f622e6279746573222c226976223a227632734f4b71382f564868516564316a222c226d6574616461746148617368223a2235366565386133303530643437346138383539663964316362373963353835336436656166393037356230313630653037613761643037616466653965613938222c226e6f6e6365446f6d61696e48617368223a2239326565643734663961373433663539643462323138303631646438323733626561333030633630396563383961666661636633393861666438333861616636222c2276657273696f6e223a327deae650d7e5702d566a212a1bd40d89dc88ea59d5704919b5d07d857414ef4a905348bce76f3adb97e756b6b1a43b973a7368a81abc78762983fc280b281237748d";
const TS_KAT_TARGET_HASH: &str = "96191884b6794ce284b3752a95485473fb2a6c5679a674ea40812ed85a25cfaa";
const TS_KAT_BLOB_ACCESS_MANIFEST_HASH: &str =
    "8de5a8bcb2c102c255e40c56a97c2d0c887b7af5c41be9e0436ec74e30923c07";
const TS_KAT_BIND_BODY_HASH: &str =
    "ae44fbff28cb6511dc96512a220fc9fcf22bf89d018c6f4c25c76b89ca1de623";
const TS_KAT_DETACH_BODY_HASH: &str =
    "86b958f9cfa14c8f761267796d60a949650289c4cbf0f7a790cdcefae665efeb";

fn kat_blob_manifest_hash(
    doc_mh: &str,
    ctr_mh: &str,
    key_epoch_id: &str,
    target_hash: &str,
) -> String {
    let active = [TS_KAT_BINDING_ID.to_owned()];
    let docs = [doc_mh.to_owned()];
    let ctrs = [ctr_mh.to_owned()];
    let epochs = [key_epoch_id.to_owned()];
    compute_blob_access_manifest_hash(&BlobAccessManifestInput {
        blob_id: BlobId::new(TS_KAT_BLOB_ID),
        organization_id: OrganizationId::new(TS_KAT_ORG_ID),
        active_binding_ids: &active,
        document_manifest_hashes: &docs,
        linked_container_manifest_hashes: &ctrs,
        linked_container_key_epoch_ids: &epochs,
        blob_key_target_hash: target_hash,
    })
    .unwrap()
}

#[test]
fn attachment_blob_v2_encryption_matches_live_typescript_kat_bit_for_bit() {
    let crypto = PureRustBulkCrypto;
    let content_key = [0x5a_u8; 32];
    let nonce_seed = [0x3c_u8; 12];
    let source = SliceBlobSource(TS_KAT_PLAINTEXT);

    let plan = prepare_blob_encryption(
        &crypto,
        TS_KAT_ORG_ID,
        TS_KAT_BLOB_ID,
        2,
        &content_key,
        &nonce_seed,
        &source,
    )
    .unwrap();

    assert_eq!(plan.plaintext_sha256, TS_KAT_PLAINTEXT_SHA256);
    assert_eq!(plan.encrypted_sha256, TS_KAT_ENCRYPTED_SHA256);
    assert_eq!(plan.encrypted_byte_length, 559);
    assert_eq!(plan.metadata_hash, TS_KAT_METADATA_HASH);
    assert_eq!(plan.nonce_domain_hash, TS_KAT_NONCE_DOMAIN_HASH);
    assert_eq!(plan.layout.part_count, 1);

    let part1 = plan.encrypt_transport_part(&crypto, &source, 0).unwrap();
    assert_eq!(part1.len(), 559);
    assert_eq!(hex_lower(&part1), TS_KAT_PART1_HEX);

    // Round-trip decrypt & verify envelope parsing.
    let parsed = parse_blob_v2_envelope(&part1).unwrap();
    assert_eq!(parsed.header.blob_id, TS_KAT_BLOB_ID);
    assert_eq!(parsed.header.content_key_epoch, 2);
    assert_eq!(parsed.header.metadata_hash, TS_KAT_METADATA_HASH);
    assert_eq!(parsed.header.nonce_domain_hash, TS_KAT_NONCE_DOMAIN_HASH);

    let decrypted = decrypt_blob_v2_bytes(
        &crypto,
        &content_key,
        TS_KAT_ORG_ID,
        TS_KAT_BLOB_ID,
        2,
        &part1,
    )
    .unwrap();
    assert_eq!(decrypted.as_slice(), TS_KAT_PLAINTEXT);

    // Tamper tests: flip byte in ciphertext, wrong org, wrong blobId, wrong key, truncated tail.
    let mut flipped = part1.clone();
    *flipped.last_mut().unwrap() ^= 0x01;
    assert!(
        decrypt_blob_v2_bytes(
            &crypto,
            &content_key,
            TS_KAT_ORG_ID,
            TS_KAT_BLOB_ID,
            2,
            &flipped
        )
        .is_err()
    );
    assert!(
        decrypt_blob_v2_bytes(
            &crypto,
            &content_key,
            "other-org",
            TS_KAT_BLOB_ID,
            2,
            &part1
        )
        .is_err()
    );
    assert!(
        decrypt_blob_v2_bytes(
            &crypto,
            &content_key,
            TS_KAT_ORG_ID,
            "22222222-2222-4222-8222-222222222222",
            2,
            &part1
        )
        .is_err()
    );
    assert!(
        decrypt_blob_v2_bytes(
            &crypto,
            &[0x5b_u8; 32],
            TS_KAT_ORG_ID,
            TS_KAT_BLOB_ID,
            2,
            &part1
        )
        .is_err()
    );
    assert!(
        decrypt_blob_v2_bytes(
            &crypto,
            &content_key,
            TS_KAT_ORG_ID,
            TS_KAT_BLOB_ID,
            2,
            &part1[..part1.len() - 1]
        )
        .is_err()
    );
}

#[test]
fn multipart_upload_parts_layout_matches_typescript_repartitioning_kat() {
    let header = vec![0x10_u8, 0x11, 0x12, 0x13, 0x14];
    let chunks: Vec<Vec<u8>> = vec![
        (0_u8..10).collect(),
        (10_u8..20).collect(),
        (20_u8..24).collect(),
    ];
    let layout = EncryptedUploadPartsLayout::new(29, 10, header).unwrap();
    assert_eq!(layout.part_count, 2);

    let p1 = layout
        .assemble_part(0, |idx| Ok(chunks[idx as usize].clone()))
        .unwrap();
    let p2 = layout
        .assemble_part(1, |idx| Ok(chunks[idx as usize].clone()))
        .unwrap();
    assert_eq!(hex_lower(&p1), "101112131400010203040506070809");
    assert_eq!(hex_lower(&p2), "0a0b0c0d0e0f1011121314151617");
    assert!(layout.assemble_part(2, |_| Ok(Vec::new())).is_err());
}

#[test]
fn attachment_target_manifest_and_event_hashes_match_live_typescript_kats() {
    let mut rng = TestRng(0x41);
    let mut seed = [0_u8; 32];
    rng.fill_bytes(&mut seed).unwrap();
    let (verify_pk, sign_sk) = ml_dsa87_keygen(&seed).unwrap();

    let doc_manifest_hash = "a".repeat(64);
    let ctr_manifest_hash = "b".repeat(64);
    let targets = vec![BlobContentKeyTargetRef {
        binding_id: TS_KAT_BINDING_ID.to_owned(),
        document_id: TS_KAT_DOC_ID.to_owned(),
        container_id: TS_KAT_CONTAINER_ID.to_owned(),
        container_manifest_hash: ctr_manifest_hash.clone(),
        container_key_epoch_id: TS_KAT_KEY_EPOCH_ID.to_owned(),
        container_key_epoch: 1,
    }];
    let target_hash = compute_blob_target_hash(&targets).unwrap();
    assert_eq!(target_hash, TS_KAT_TARGET_HASH);

    let blob_manifest_hash = kat_blob_manifest_hash(
        &doc_manifest_hash,
        &ctr_manifest_hash,
        TS_KAT_KEY_EPOCH_ID,
        &target_hash,
    );
    assert_eq!(blob_manifest_hash, TS_KAT_BLOB_ACCESS_MANIFEST_HASH);

    let signer = AttachmentEventSigner {
        signer_user_id: "user-kat-1",
        signer_device_id: "dev-kat-1",
        signer_public_key: &verify_pk,
        signer_secret_key: &sign_sk,
    };
    let sign_in = AttachmentEventSignInput {
        event_id: "ev-kat-1",
        organization_id: TS_KAT_ORG_ID,
        binding_id: TS_KAT_BINDING_ID,
        blob_id: TS_KAT_BLOB_ID,
        document_id: TS_KAT_DOC_ID,
        slot_id: TS_KAT_SLOT_ID,
        document_manifest_hash: &doc_manifest_hash,
        authorizing_container_manifest_hashes: std::slice::from_ref(&ctr_manifest_hash),
        signed_at: "2026-04-01T00:00:00.000Z",
    };
    let bind_ev = sign_blob_attachment_bind_event(&mut rng, &signer, &sign_in, None).unwrap();
    assert_eq!(
        bind_ev.event_json.get("bodyHash").and_then(Value::as_str),
        Some(TS_KAT_BIND_BODY_HASH)
    );

    let detach_ev = sign_blob_attachment_detach_event(&mut rng, &signer, &sign_in).unwrap();
    assert_eq!(
        detach_ev.event_json.get("bodyHash").and_then(Value::as_str),
        Some(TS_KAT_DETACH_BODY_HASH)
    );

    // KEM wrap & unwrap round-trip with tamper checks (derived from container KEK).
    let container_kek = [0x42_u8; 32];
    let kp = derive_container_kek_wrapping_key_pair(TS_KAT_CONTAINER_ID, &container_kek).unwrap();
    let content_key = [0x5a_u8; 32];
    let mut pks = StringMap::new();
    pks.insert(TS_KAT_KEY_EPOCH_ID.to_owned(), kp.public_key);
    let wrapped =
        wrap_blob_content_key_targets(&mut rng, TS_KAT_BLOB_ID, 2, &content_key, &targets, &pks)
            .unwrap();
    let mut keks = StringMap::new();
    keks.insert(
        TS_KAT_KEY_EPOCH_ID.to_owned(),
        Zeroizing::new(container_kek),
    );

    let wrapped_targets = parse_blob_wrapped_key_targets(&wrapped);
    let unwrapped = unwrap_blob_content_key_from_targets(
        BlobId::new(TS_KAT_BLOB_ID),
        2,
        TS_KAT_BINDING_ID,
        DocumentId::new(TS_KAT_DOC_ID),
        &wrapped_targets,
        &keks,
    )
    .unwrap();
    assert_eq!(*unwrapped, content_key);

    // Wrong blob_id or wrong epoch must fail AEAD AAD check.
    assert!(
        unwrap_blob_content_key_from_targets(
            BlobId::new("22222222-2222-4222-8222-222222222222"),
            2,
            TS_KAT_BINDING_ID,
            DocumentId::new(TS_KAT_DOC_ID),
            &wrapped_targets,
            &keks
        )
        .is_err()
    );
    assert!(
        unwrap_blob_content_key_from_targets(
            BlobId::new(TS_KAT_BLOB_ID),
            3,
            TS_KAT_BINDING_ID,
            DocumentId::new(TS_KAT_DOC_ID),
            &wrapped_targets,
            &keks
        )
        .is_err()
    );
}

#[test]
#[allow(clippy::too_many_lines)]
fn verify_attachment_binding_enforces_write_authorization_anchor_and_signatures() {
    let mut rng = TestRng(0x63);
    let mut seed = [0_u8; 32];
    rng.fill_bytes(&mut seed).unwrap();
    let (verify_pk, sign_sk) = ml_dsa87_keygen(&seed).unwrap();

    let doc_manifest_hash = "a".repeat(64);
    let doc_target_hash = "c".repeat(64);
    let ctr_manifest_hash = "b".repeat(64);
    let rogue_ctr_manifest_hash = "d".repeat(64);

    let targets = vec![BlobContentKeyTargetRef {
        binding_id: TS_KAT_BINDING_ID.to_owned(),
        document_id: TS_KAT_DOC_ID.to_owned(),
        container_id: TS_KAT_CONTAINER_ID.to_owned(),
        container_manifest_hash: ctr_manifest_hash.clone(),
        container_key_epoch_id: TS_KAT_KEY_EPOCH_ID.to_owned(),
        container_key_epoch: 1,
    }];
    let target_hash = compute_blob_target_hash(&targets).unwrap();
    let blob_manifest_hash = kat_blob_manifest_hash(
        &doc_manifest_hash,
        &ctr_manifest_hash,
        TS_KAT_KEY_EPOCH_ID,
        &target_hash,
    );

    let signer = AttachmentEventSigner {
        signer_user_id: "user-kat-1",
        signer_device_id: "dev-kat-1",
        signer_public_key: &verify_pk,
        signer_secret_key: &sign_sk,
    };
    let bind_ev = sign_blob_attachment_bind_event(
        &mut rng,
        &signer,
        &AttachmentEventSignInput {
            event_id: "ev-verify-1",
            organization_id: TS_KAT_ORG_ID,
            binding_id: TS_KAT_BINDING_ID,
            blob_id: TS_KAT_BLOB_ID,
            document_id: TS_KAT_DOC_ID,
            slot_id: TS_KAT_SLOT_ID,
            document_manifest_hash: &doc_manifest_hash,
            authorizing_container_manifest_hashes: std::slice::from_ref(&ctr_manifest_hash),
            signed_at: "2026-04-01T00:00:00.000Z",
        },
        None,
    )
    .unwrap();
    let hdr = sign_blob_attachment_write_header(
        &mut rng,
        &signer,
        &BlobWriteHeaderSignInput {
            organization_id: TS_KAT_ORG_ID,
            blob_id: TS_KAT_BLOB_ID,
            blob_access_manifest_hash: &blob_manifest_hash,
            content_key_epoch: 2,
            target_hash: &target_hash,
            nonce_domain_hash: TS_KAT_NONCE_DOMAIN_HASH,
            metadata_hash: TS_KAT_METADATA_HASH,
            encrypted_sha256: TS_KAT_ENCRYPTED_SHA256,
            authorizing_container_manifest_hashes: std::slice::from_ref(&ctr_manifest_hash),
            signed_at: "2026-04-01T00:00:00.000Z",
        },
    )
    .unwrap();

    let blob_kek_targets = json!({
        "blobId": TS_KAT_BLOB_ID,
        "organizationId": TS_KAT_ORG_ID,
        "activeBindingIds": [TS_KAT_BINDING_ID],
        "documentManifestHashes": [doc_manifest_hash],
        "linkedContainerManifestHashes": [ctr_manifest_hash],
        "linkedContainerKeyEpochIds": [TS_KAT_KEY_EPOCH_ID],
        "targets": targets.iter().map(BlobContentKeyTargetRef::to_json).collect::<Vec<_>>(),
        "blobKeyTargetHash": target_hash,
        "blobAccessManifestHash": blob_manifest_hash,
    });
    let binding_bundle = json!({
        "event": bind_ev.event_json,
        "body": bind_ev.body_json,
        "eventHash": bind_ev.event_hash,
    });
    let doc_auth = DocumentWriteAuthorizationEvidence::single_direct_container(
        TS_KAT_DOC_ID,
        TS_KAT_ORG_ID,
        &doc_manifest_hash,
        &doc_target_hash,
        TS_KAT_CONTAINER_ID,
        &ctr_manifest_hash,
        &[json!({
            "subjectType": "user",
            "subjectId": "user-kat-1",
            "accessLevel": "write",
        })],
        false,
    );
    let mut pub_keys = WriterKeyMap::new();
    let fp = hex_lower(&sha256_bytes(&verify_pk));
    pub_keys.insert(
        WriterKeyIdentity {
            writer_user_id: "user-kat-1".to_owned(),
            writer_device_id: "dev-kat-1".to_owned(),
            writer_key_fingerprint: fp,
        },
        verify_pk.clone(),
    );

    let run_verify = |write_header: &Value, write_authorization: &Value| {
        verify_attachment_binding_and_write_header(&AttachmentBindingVerifyInput {
            binding_id: TS_KAT_BINDING_ID,
            blob_id: TS_KAT_BLOB_ID,
            document_id: TS_KAT_DOC_ID,
            slot_id: TS_KAT_SLOT_ID,
            previous_binding_id: None,
            document_manifest_hash: &doc_manifest_hash,
            organization_id: TS_KAT_ORG_ID,
            binding_event_bundle: &binding_bundle,
            write_header,
            content_key_epoch: 2,
            blob_kek_targets: &blob_kek_targets,
            write_authorization,
            document_authorization: &doc_auth,
            signer_public_keys: &pub_keys,
        })
    };

    // 1. Happy path succeeds.
    let verified = run_verify(&hdr.header_json, &blob_kek_targets).unwrap();
    assert_eq!(verified.blob_key_target_hash, TS_KAT_TARGET_HASH);

    // 2. SECURITY: Unanchored same-org container in writeAuthorization MUST be rejected!
    let rogue_targets = vec![BlobContentKeyTargetRef {
        binding_id: TS_KAT_BINDING_ID.to_owned(),
        document_id: TS_KAT_DOC_ID.to_owned(),
        container_id: "ctr-rogue-same-org".to_owned(),
        container_manifest_hash: rogue_ctr_manifest_hash.clone(),
        container_key_epoch_id: "cke-rogue-1".to_owned(),
        container_key_epoch: 1,
    }];
    let rogue_th = compute_blob_target_hash(&rogue_targets).unwrap();
    let rogue_bmh = kat_blob_manifest_hash(
        &doc_manifest_hash,
        &rogue_ctr_manifest_hash,
        "cke-rogue-1",
        &rogue_th,
    );
    let rogue_hdr = sign_blob_attachment_write_header(
        &mut rng,
        &signer,
        &BlobWriteHeaderSignInput {
            organization_id: TS_KAT_ORG_ID,
            blob_id: TS_KAT_BLOB_ID,
            blob_access_manifest_hash: &rogue_bmh,
            content_key_epoch: 2,
            target_hash: &rogue_th,
            nonce_domain_hash: TS_KAT_NONCE_DOMAIN_HASH,
            metadata_hash: TS_KAT_METADATA_HASH,
            encrypted_sha256: TS_KAT_ENCRYPTED_SHA256,
            authorizing_container_manifest_hashes: std::slice::from_ref(&rogue_ctr_manifest_hash),
            signed_at: "2026-04-01T00:00:00.000Z",
        },
    )
    .unwrap();
    let rogue_write_auth = json!({
        "blobId": TS_KAT_BLOB_ID,
        "organizationId": TS_KAT_ORG_ID,
        "activeBindingIds": [TS_KAT_BINDING_ID],
        "documentManifestHashes": [doc_manifest_hash],
        "linkedContainerManifestHashes": [rogue_ctr_manifest_hash],
        "linkedContainerKeyEpochIds": ["cke-rogue-1"],
        "targets": rogue_targets.iter().map(BlobContentKeyTargetRef::to_json).collect::<Vec<_>>(),
        "blobKeyTargetHash": rogue_th,
        "blobAccessManifestHash": rogue_bmh,
    });
    let err = run_verify(&rogue_hdr.header_json, &rogue_write_auth).unwrap_err();
    assert!(
        matches!(err, SyncError::Crypto(ref m) if m.contains("anchored")),
        "expected anchor refusal, got {err:?}"
    );

    // 3. Tampered WriteHeader ciphertextHash MUST be rejected.
    let mut bad_hdr = hdr.header_json.clone();
    bad_hdr["ciphertextHash"] = json!("f".repeat(64));
    assert!(run_verify(&bad_hdr, &blob_kek_targets).is_err());
}
