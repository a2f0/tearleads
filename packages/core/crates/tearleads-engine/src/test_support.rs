#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpResponse, PortError, RngPort, StoragePort,
};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, StagedAttachmentUpload, StagedMultipartUpload,
};
use tearleads_client::repos::containers::{
    ContainerRecord, get_personal_root_proof, list_verified_organization_roots, upsert_container,
};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentRecord, DocumentSyncFailure, find_document_by_server_id,
    upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_client::repos::tombstone_holds::list_tombstone_holds_of_document;
use tearleads_client::schema::ensure_full_database_schema;

use crate::auth::register::RegisteredIdentity;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::encode_base64;
use crate::sync::attachments::{
    AttachmentAccessMaterial, AttachmentEventSigner, BlobContentKeyTargetRef,
};
use crate::sync::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::folder_key_currency::FolderPublicKey;
use crate::sync::held_placements::{
    VerifiedDocumentHeadRef, note_known_holds, settle_document_by_verified_head,
};
use crate::sync::hex_lower;

#[path = "test_support_attachments.rs"]
mod attachments;
#[path = "test_support_identity.rs"]
mod identity;

pub(crate) use self::identity::device_list_change;

pub(crate) use self::attachments::{
    AttachmentBindingIds, AttachmentPlace, DirectContainerAuthFixture, blob_kek_targets_json,
    build_signed_attachment_summary_json,
};
pub(crate) use self::identity::{
    peer_claim_signer, read_from_the_start, test_signed_root_identity_json,
    test_signed_root_identity_pop, test_signed_user_identity_json,
};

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

/// A folder at the top of `org-1` that this device made and has not sent yet.
pub(crate) fn local_folder(id: &str) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: None,
        metadata_document_id: None,
        system_slot: None,
        display_name: Some(id.to_owned()),
        icon: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: true,
        local_created_at: "2026-04-01T00:00:00Z".to_owned(),
        local_updated_at: "2026-04-01T00:00:00Z".to_owned(),
        server_created_at: None,
        server_updated_at: None,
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
            organization_id: org_id.to_owned(),
            parent_id: parent_id.map(str::to_owned),
            metadata_document_id: Some(format!("meta-{id}")),
            root_lane_member,
            server_created_at: Some("2026-04-01T00:00:00Z".to_owned()),
            server_updated_at: Some("2026-04-01T00:00:00Z".to_owned()),
            ..local_folder(id)
        },
    )
    .unwrap();
}

/// A folder of `org-1` that no listing of the server has shown yet.
pub(crate) fn seed_unlisted_container(
    db: &mut impl StoragePort,
    id: &str,
    parent_id: Option<&str>,
) {
    upsert_container(
        db,
        &ContainerRecord {
            parent_id: parent_id.map(str::to_owned),
            metadata_document_id: Some(format!("meta-{id}")),
            display_name: None,
            root_lane_member: parent_id.is_none(),
            ..local_folder(id)
        },
    )
    .unwrap();
}

/// An update of a note that was sent or pulled, and is not yet in its snapshot.
pub(crate) fn settled_note_update(
    origin: SettledTailOrigin,
    id: &str,
    local_id: &str,
    update: &[u8],
    created_at: &str,
) -> DocumentHistoryUpdate {
    DocumentHistoryUpdate {
        id: id.to_owned(),
        app_kind: "notes".to_owned(),
        local_id: local_id.to_owned(),
        update_data: encode_base64(update),
        created_at: created_at.to_owned(),
        state: HistoryUpdateState::SettledTail {
            origin,
            rekey_count: 0,
        },
    }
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

/// The summary row of a note in `container_id`.
pub(crate) fn note_projection(
    local_id: &str,
    document_id: &str,
    container_id: &str,
    at: &str,
) -> DocumentProjectionRecord {
    DocumentProjectionRecord {
        local_id: local_id.to_owned(),
        document_id: Some(document_id.to_owned()),
        container_id: Some(container_id.to_owned()),
        organization_id: Some("org-1".to_owned()),
        document_kind: "note".to_owned(),
        icon: None,
        title: "Note".to_owned(),
        updated_at: at.to_owned(),
    }
}

/// The row of a document that this device has synced and not changed since.
pub(crate) fn synced_document(app_kind: &str, local_id: &str, document_id: &str) -> DocumentRecord {
    DocumentRecord {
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
    }
}

pub(crate) fn seed_document_stub(
    db: &mut impl StoragePort,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) {
    upsert_document(db, &synced_document(app_kind, local_id, document_id)).unwrap();
}

/// The device stores what a verified head of a document says: that it is in
/// `folders` at `epoch`, with the hash `mh-<epoch>`.
pub(crate) fn read_document_head(
    db: &mut impl StoragePort,
    app_kind: &str,
    document_id: &str,
    epoch: i64,
    folders: &[&str],
) {
    let row = find_document_by_server_id(db, app_kind, document_id).unwrap();
    let mut head = json!({
        "documentId": document_id,
        "contentKeyBundle": { "contentKeyEpoch": 1 },
        "documentManifest": {
            "manifestHash": format!("mh-{epoch}"),
            "state": {
                "organizationId": "org-1",
                "documentId": document_id,
                "epoch": epoch,
                "linkedContainerIds": folders,
            },
        },
    });
    let (local_id, now) = (row.unwrap().local_id, "2026-06-01T00:00:00.000Z");
    let known = list_tombstone_holds_of_document(db, document_id).unwrap();
    note_known_holds(&mut head, &known);
    let id = document_id;
    let head = VerifiedDocumentHeadRef::from_verified(&head);
    let _ = settle_document_by_verified_head(db, app_kind, &local_id, id, head, now).unwrap();
}

/// Registration has just signed the root, so this device trusts it at once.
pub(crate) fn assert_own_root<S: StoragePort + ?Sized>(
    db: &mut S,
    registered: &RegisteredIdentity,
) {
    let (organization, user) = (&registered.organization_id, &registered.user_id);
    let roots = list_verified_organization_roots(db, organization, Some(user)).unwrap();
    assert_eq!(roots, [registered.root_container_id.as_str()]);
    let proof = get_personal_root_proof(db, organization, &registered.root_container_id)
        .unwrap()
        .expect("registration must persist signed personal root proof");
    let pin_row = db
        .exec(&tearleads_client::ports::SqlQuery {
            sql: r#"SELECT signing_public_key FROM "trusted_user_identity_pins"
                    WHERE user_id = ?1 AND provenance = 'self' LIMIT 1"#
                .to_owned(),
            bindings: vec![tearleads_client::ports::SqlValue::Text(user.clone())],
        })
        .unwrap();
    let pk_b64 = match pin_row.rows[0].columns.get("signing_public_key") {
        Some(tearleads_client::ports::SqlValue::Text(s)) => s.as_str(),
        _ => panic!("expected signing_public_key text"),
    };
    let pk = tearleads_core::keying::base64::decode_canonical_base64(pk_b64).unwrap();
    assert_eq!(
        crate::sync::session_root::verify_personal_root_proof(&proof, &pk).as_deref(),
        Some(user.as_str())
    );
}

/// Test blob store that fails writes with [`crate::blobs::BlobError::StorageFull`]
/// once `remaining_writes` reaches zero.
pub(crate) struct StorageFullBlobStore {
    pub(crate) inner: crate::blobs::MemoryBlobStore,
    pub(crate) remaining_writes: usize,
}

impl StorageFullBlobStore {
    fn consume_write_budget(&mut self) -> Result<(), crate::blobs::BlobError> {
        let Some(next) = self.remaining_writes.checked_sub(1) else {
            return Err(crate::blobs::BlobError::StorageFull("ENOSPC".to_owned()));
        };
        self.remaining_writes = next;
        Ok(())
    }
}

impl crate::blobs::BlobStorePort for StorageFullBlobStore {
    fn read_blob(&mut self, key: &str) -> Result<Option<Vec<u8>>, crate::blobs::BlobError> {
        self.inner.read_blob(key)
    }

    fn open_byte_source(
        &mut self,
        key: &str,
    ) -> Result<Option<Box<dyn crate::blobs::BlobByteSource>>, crate::blobs::BlobError> {
        self.inner.open_byte_source(key)
    }

    fn write_blob(&mut self, key: &str, bytes: &[u8]) -> Result<(), crate::blobs::BlobError> {
        self.consume_write_budget()?;
        self.inner.write_blob(key, bytes)
    }

    fn write_byte_source(
        &mut self,
        key: &str,
        source: &dyn crate::blobs::BlobByteSource,
    ) -> Result<(), crate::blobs::BlobError> {
        self.consume_write_budget()?;
        self.inner.write_byte_source(key, source)
    }

    fn delete_blob(&mut self, key: &str) -> Result<(), crate::blobs::BlobError> {
        self.inner.delete_blob(key)
    }
}

/// Test [`StoragePort`] that succeeds on `SAVEPOINT`, fails SQL writes/reads
/// with `PortError::StorageFull`, and mimics real SQLite auto-aborting the
/// enclosing savepoint (`"no such savepoint"`) on `ROLLBACK` / `RELEASE`.
pub(crate) struct AutoAbortOnFullStorage;

impl StoragePort for AutoAbortOnFullStorage {
    fn exec(
        &mut self,
        query: &tearleads_client::ports::SqlQuery,
    ) -> Result<tearleads_client::ports::SqlQueryResult, tearleads_client::ports::PortError> {
        let sql = query.sql.trim();
        if sql.starts_with("SAVEPOINT ") {
            Ok(tearleads_client::ports::SqlQueryResult::default())
        } else if sql.starts_with("ROLLBACK TO SAVEPOINT") || sql.starts_with("RELEASE SAVEPOINT") {
            Err(tearleads_client::ports::PortError::Io(
                "no such savepoint".to_owned(),
            ))
        } else {
            Err(tearleads_client::ports::PortError::StorageFull(
                "SQLITE_FULL: database or disk is full".to_owned(),
            ))
        }
    }
}
