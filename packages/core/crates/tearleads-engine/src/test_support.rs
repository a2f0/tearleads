#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpResponse, PortError, RngPort, StoragePort,
};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, StagedAttachmentUpload, StagedMultipartUpload,
};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::attachments::{
    AttachmentAccessMaterial, AttachmentEventSignInput, AttachmentEventSigner,
    BlobContentKeyTargetRef, BlobEncryptionPlan, BlobWriteHeaderSignInput,
    compute_blob_access_manifest_hash, compute_blob_target_hash, sign_blob_attachment_bind_event,
    sign_blob_attachment_write_header, wrap_blob_content_key_targets,
};
use crate::sync::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::folder_key_currency::FolderPublicKey;
use crate::sync::hex_lower;

pub(crate) struct FixedClock(pub(crate) u64);

impl ClockPort for FixedClock {
    fn now_ms(&self) -> u64 {
        self.0
    }
}

pub(crate) struct TestRng(pub(crate) u8);

impl RngPort for TestRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for slot in dest.iter_mut() {
            self.0 = self.0.wrapping_add(29);
            *slot = self.0;
        }
        Ok(())
    }
}

pub(crate) fn open_chacha_db(
    dir: &TempTestDir,
    name: &str,
    key_byte: u8,
) -> NativeSqliteConnection {
    let path = dir.path().join(name);
    let key = [key_byte; 32];
    let mut conn = NativeSqliteConnection::open_persistent(path.to_str().unwrap(), &key).unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

static TEMP_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Self-cleaning temporary test directory removed automatically on [`Drop`],
/// even if a test panics.
pub(crate) struct TempTestDir(PathBuf);

impl TempTestDir {
    pub(crate) fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tearleads-engine-{prefix}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempTestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(crate) struct AttachmentTestFixture {
    pub(crate) dsa_pk: Vec<u8>,
    pub(crate) dsa_sk: Vec<u8>,
    pub(crate) dsa_fp: String,
    pub(crate) container_kek: [u8; 32],
    pub(crate) kem_pk: Vec<u8>,
}

impl AttachmentTestFixture {
    pub(crate) fn new(rng: &mut TestRng) -> Self {
        let mut dsa_seed = [0_u8; 32];
        rng.fill_bytes(&mut dsa_seed).unwrap();
        let (verify_pk, sign_sk) = ml_dsa87_keygen(&dsa_seed).unwrap();
        let dsa_fp = hex_lower(&sha256_bytes(&verify_pk));
        let mut container_kek = [0_u8; 32];
        rng.fill_bytes(&mut container_kek).unwrap();
        let kp = derive_container_kek_wrapping_key_pair("ctr-1", &container_kek).unwrap();
        Self {
            dsa_pk: verify_pk,
            dsa_sk: sign_sk,
            dsa_fp,
            container_kek,
            kem_pk: kp.public_key,
        }
    }

    pub(crate) fn signer(&self) -> AttachmentEventSigner<'_> {
        AttachmentEventSigner {
            signer_user_id: "user-test",
            signer_device_id: "dev-test",
            signer_public_key: &self.dsa_pk,
            signer_secret_key: &self.dsa_sk,
        }
    }

    pub(crate) fn access(
        &self,
        doc_manifest_hash: &str,
        ctr_manifest_hash: &str,
    ) -> AttachmentAccessMaterial {
        let mut pks = tearleads_core::canonical::StringMap::new();
        let public_key = FolderPublicKey::of_path(
            &[json!({ "state": {
                "containerKeyEpochId": "cke-1",
                "containerKeyPublicKey": encode_canonical_base64(&self.kem_pk),
            } })],
            &[json!({ "containerKeyEpochId": "cke-1" })],
        )
        .unwrap();
        pks.insert("cke-1".to_owned(), public_key);
        AttachmentAccessMaterial {
            organization_id: "org-1".to_owned(),
            document_manifest_hash: doc_manifest_hash.to_owned(),
            authorizing_container_path_refs: json!([[ctr_manifest_hash]]),
            authorizing_container_manifest_hashes: vec![ctr_manifest_hash.to_owned()],
            wrap_targets: vec![BlobContentKeyTargetRef {
                binding_id: String::new(),
                document_id: "doc-1".to_owned(),
                container_id: "ctr-1".to_owned(),
                container_manifest_hash: ctr_manifest_hash.to_owned(),
                container_key_epoch_id: "cke-1".to_owned(),
                container_key_epoch: 1,
            }],
            container_public_keys_by_epoch_id: pks,
        }
    }
}

pub(crate) fn raw_resp(status: u16, body: Vec<u8>) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "X-Tearleads-Api-Version".to_owned(),
            value: "7".to_owned(),
        }],
        body,
    }
}

pub(crate) fn make_bind_ack_from_request(
    req_body: &serde_json::Value,
    blob_id: &str,
) -> serde_json::Value {
    use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
    let (ev, body, ckb, wh) = (
        &req_body["event"],
        &req_body["body"],
        &req_body["contentKeyBundle"],
        &req_body["stagedBlob"]["writeHeader"],
    );
    let ev_str = serde_json::to_string(ev).unwrap();
    let event_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&ev_str).unwrap(),
    ));
    let wh_str = serde_json::to_string(wh).unwrap();
    let write_header_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::WriteHeader,
        &parse_canonical_json(&wh_str).unwrap(),
    ));
    json!({
        "bindingId": body["bindingId"],
        "blobId": blob_id,
        "documentId": body["documentId"],
        "slotId": body["slotId"],
        "previousBindingId": body["expectedBindingId"],
        "documentManifestHash": body["documentManifestHash"],
        "blobAccessManifestHash": wh["accessManifestHash"],
        "blobKeyTargetHash": ckb["targetHash"],
        "contentKeyEpoch": ckb["contentKeyEpoch"],
        "eventHash": event_hash,
        "writeHeaderHash": write_header_hash,
    })
}

pub(crate) fn staged_pending_attachment(
    local_id: &str,
    slot_id: &str,
    storage_key: &str,
    payload: &[u8],
    blob_id: &str,
    stage_id: &str,
) -> PendingAttachmentRecord {
    let sha = hex_lower(&sha256_bytes(payload));
    PendingAttachmentRecord {
        local_id: local_id.to_owned(),
        slot_id: slot_id.to_owned(),
        name: "secret.bin".to_owned(),
        mime_type: Some("application/octet-stream".to_owned()),
        storage_key: storage_key.to_owned(),
        byte_length: i64::try_from(payload.len()).unwrap(),
        content_sha256: sha.clone(),
        created_at: "2026-04-01T00:00:00.000Z".to_owned(),
        requeued: false,
        upload: Some(StagedAttachmentUpload {
            blob_id: blob_id.to_owned(),
            content_key: encode_canonical_base64(&[0x77_u8; 32]),
            iv: encode_canonical_base64(&[0x33_u8; 12]),
            content_key_epoch: 1,
            plaintext_sha256: sha,
            multipart: Some(StagedMultipartUpload {
                part_size: 5_243_500,
                stage_id: stage_id.to_owned(),
            }),
        }),
    }
}

pub(crate) fn seed_container(
    db: &mut impl StoragePort,
    id: &str,
    org_id: &str,
    parent_id: Option<&str>,
    root_lane_member: bool,
) {
    upsert_container(
        db,
        &ContainerRecord {
            id: id.to_owned(),
            organization_id: org_id.to_owned(),
            parent_id: parent_id.map(str::to_owned),
            system_slot: None,
            metadata_document_id: Some(format!("meta-{id}")),
            effective_access_level: "admin".to_owned(),
            display_name: Some(id.to_owned()),
            icon: None,
            root_lane_member,
            local_created_at: "2026-04-01T00:00:00Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00Z".to_owned(),
            server_created_at: Some("2026-04-01T00:00:00Z".to_owned()),
            server_updated_at: Some("2026-04-01T00:00:00Z".to_owned()),
        },
    )
    .unwrap();
}

/// The device has verified the policy of `org_id`, which `user_id` founded.
pub(crate) fn seed_founder(db: &mut impl StoragePort, org_id: &str, user_id: &str) {
    let state = json!({ "version": 1, "signerUserId": user_id });
    let bundle = PrincipalPolicyBundle {
        principal_type: "organization".to_owned(),
        principal_id: org_id.to_owned(),
        state_hash: format!("state-{org_id}"),
        is_current: true,
        identity_bundle_format: 1,
        current_state_json: state.to_string(),
        current_payload_json: "{}".to_owned(),
        current_projection_json: "{}".to_owned(),
        current_grants_json: "[]".to_owned(),
        current_member_envelopes_json: "[]".to_owned(),
        previous_states_json: "[]".to_owned(),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
    };
    assert!(save_current_principal_policy_bundle(db, &bundle, 1, None, None, &[]).unwrap());
}

pub(crate) fn seed_document_stub(
    db: &mut impl StoragePort,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) {
    upsert_document(
        db,
        &DocumentRecord {
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(document_id.to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "write".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
}

/// The folder that an attachment is bound in, and who signs for it.
pub(crate) struct AttachmentPlace<'a> {
    pub(crate) signer: AttachmentEventSigner<'a>,
    pub(crate) organization_id: &'a str,
    pub(crate) container_id: &'a str,
    pub(crate) container_key_epoch_id: &'a str,
    pub(crate) container_public_key: &'a [u8],
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_signed_attachment_summary_json(
    fx: &AttachmentTestFixture,
    rng: &mut TestRng,
    blob_id: &str,
    binding_id: &str,
    document_id: &str,
    slot_id: &str,
    doc_mh: &str,
    ctr_mh: &str,
    content_key: &[u8; 32],
    plan: &BlobEncryptionPlan,
) -> Value {
    let place = AttachmentPlace {
        signer: fx.signer(),
        organization_id: "org-1",
        container_id: "ctr-1",
        container_key_epoch_id: "cke-1",
        container_public_key: &fx.kem_pk,
    };
    build_signed_attachment_listing(
        &place,
        rng,
        blob_id,
        binding_id,
        document_id,
        slot_id,
        doc_mh,
        ctr_mh,
        content_key,
        plan,
    )
}

/// The server's list of one attachment, signed in `place`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_signed_attachment_listing(
    place: &AttachmentPlace<'_>,
    rng: &mut TestRng,
    blob_id: &str,
    binding_id: &str,
    document_id: &str,
    slot_id: &str,
    doc_mh: &str,
    ctr_mh: &str,
    content_key: &[u8; 32],
    plan: &BlobEncryptionPlan,
) -> Value {
    let organization_id = place.organization_id;
    let epoch_id = place.container_key_epoch_id;
    let targets = vec![BlobContentKeyTargetRef {
        binding_id: binding_id.to_owned(),
        document_id: document_id.to_owned(),
        container_id: place.container_id.to_owned(),
        container_manifest_hash: ctr_mh.to_owned(),
        container_key_epoch_id: epoch_id.to_owned(),
        container_key_epoch: 1,
    }];
    let target_hash = compute_blob_target_hash(&targets).unwrap();
    let blob_mh = compute_blob_access_manifest_hash(&json!({
        "version": 1,
        "blobId": blob_id,
        "organizationId": organization_id,
        "activeBindingIds": [binding_id],
        "documentManifestHashes": [doc_mh],
        "linkedContainerManifestHashes": [ctr_mh],
        "linkedContainerKeyEpochIds": [epoch_id],
        "blobKeyTargetHash": target_hash,
    }))
    .unwrap();
    let mut pks = tearleads_core::canonical::StringMap::new();
    pks.insert(epoch_id.to_owned(), place.container_public_key.to_vec());
    let wrapped =
        wrap_blob_content_key_targets(rng, blob_id, 1, content_key, &targets, &pks).unwrap();
    let bind_ev = sign_blob_attachment_bind_event(
        rng,
        &place.signer,
        &AttachmentEventSignInput {
            event_id: "ev-ct-1",
            organization_id,
            binding_id,
            blob_id,
            document_id,
            slot_id,
            document_manifest_hash: doc_mh,
            authorizing_container_manifest_hashes: &[ctr_mh.to_owned()],
            signed_at: "2026-04-01T00:00:00.000Z",
        },
        None,
    )
    .unwrap();
    let hdr = sign_blob_attachment_write_header(
        rng,
        &place.signer,
        &BlobWriteHeaderSignInput {
            organization_id,
            blob_id,
            blob_access_manifest_hash: &blob_mh,
            content_key_epoch: 1,
            target_hash: &target_hash,
            nonce_domain_hash: &plan.nonce_domain_hash,
            metadata_hash: &plan.metadata_hash,
            encrypted_sha256: &plan.encrypted_sha256,
            authorizing_container_manifest_hashes: &[ctr_mh.to_owned()],
            signed_at: "2026-04-01T00:00:00.000Z",
        },
    )
    .unwrap();
    json!([{
        "bindingId": binding_id,
        "blobId": blob_id,
        "slotId": slot_id,
        "previousBindingId": Value::Null,
        "documentManifestHash": doc_mh,
        "bindingEvent": {
            "event": bind_ev.event_json,
            "body": bind_ev.body_json,
            "eventHash": bind_ev.event_hash,
        },
        "writeHeader": hdr.header_json,
        "blobKekTargets": {
            "blobId": blob_id,
            "organizationId": organization_id,
            "activeBindingIds": [binding_id],
            "documentManifestHashes": [doc_mh],
            "linkedContainerManifestHashes": [ctr_mh],
            "linkedContainerKeyEpochIds": [epoch_id],
            "targets": targets.iter().map(BlobContentKeyTargetRef::to_json).collect::<Vec<_>>(),
            "blobKeyTargetHash": target_hash,
            "blobAccessManifestHash": blob_mh,
        },
        "writeAuthorization": {
            "blobId": blob_id,
            "organizationId": organization_id,
            "activeBindingIds": [binding_id],
            "documentManifestHashes": [doc_mh],
            "linkedContainerManifestHashes": [ctr_mh],
            "linkedContainerKeyEpochIds": [epoch_id],
            "blobKeyTargetHash": target_hash,
            "blobAccessManifestHash": blob_mh,
        },
        "contentKeyBundle": {
            "contentKeyEpoch": 1,
            "targetHash": target_hash,
            "targets": wrapped,
        },
    }])
}
