//! Shared fixture harness and builders for `seed::tests_v9*` local tests.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use loro::LoroDoc;
use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::MemoryBlobStore;
use crate::crdt::{encode_base64, encode_version_vector, export_full_history_snapshot};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit,
    DocumentSessionManager, OpenDocumentSessionOptions,
};
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::deterministic::{seed_digest_bytes, seed_digest_str, seed_system_container_id};
use super::runner::{SeedContinuityLocalInput, SeedContinuityLocalReport, seed_continuity_local};
use super::spec::MemoryAssetSource;
use super::verify::{VerifySeedLocalInput, VerifySeedReport, verify_seed_local};

pub(super) struct V9LocalHarness {
    pub(super) _dir: TempTestDir,
    pub(super) db: NativeSqliteConnection,
    pub(super) blobs: MemoryBlobStore,
    pub(super) clock: FixedClock,
    pub(super) contacts_id: String,
}

impl V9LocalHarness {
    pub(super) fn new(
        dir_name: &str,
        db_name: &str,
        db_seed: u8,
        key_byte: u8,
    ) -> (Self, [u8; 32]) {
        let (mut h, key) = Self::root_only(dir_name, db_name, db_seed, key_byte);
        seed_container(&mut h.db, &h.contacts_id, "org-1", Some("root-1"), false);
        (h, key)
    }

    pub(super) fn root_only(
        dir_name: &str,
        db_name: &str,
        db_seed: u8,
        key_byte: u8,
    ) -> (Self, [u8; 32]) {
        let dir = TempTestDir::new(dir_name);
        let mut db = open_chacha_db(&dir, db_name, db_seed);
        let key = [key_byte; 32];
        seed_container(&mut db, "root-1", "org-1", None, true);
        let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
        (
            Self {
                _dir: dir,
                db,
                blobs: MemoryBlobStore::new(),
                clock: FixedClock(1_775_001_600_000),
                contacts_id,
            },
            key,
        )
    }

    pub(super) fn seed(
        &mut self,
        source: &mut MemoryAssetSource,
        input: &SeedContinuityLocalInput<'_>,
    ) -> SeedContinuityLocalReport {
        seed_continuity_local(&mut self.db, &mut self.blobs, &self.clock, source, input).unwrap()
    }

    pub(super) fn verify(
        &mut self,
        source: &mut MemoryAssetSource,
        input: &VerifySeedLocalInput<'_>,
    ) -> VerifySeedReport {
        verify_seed_local(&mut self.db, &mut self.blobs, source, input).unwrap()
    }
}

pub(super) fn v9_local_input<'a>(
    key: &'a [u8; 32],
    peer_seed: &'a str,
) -> SeedContinuityLocalInput<'a> {
    SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: key,
        epoch1_user_encryption_secret_key: None,
        reference_date: Some("2026-04-01"),
        apply_member_additions: false,
        owner_self_contact_local_id: None,
        owner_encapsulation_public_key_b64: None,
        runtime_peer_seed: Some(peer_seed),
    }
}

pub(super) fn v9_verify_input(key: &[u8; 32]) -> VerifySeedLocalInput<'_> {
    VerifySeedLocalInput {
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: key,
        epoch1_user_encryption_secret_key: None,
        verify_folders_reference_date: Some("2026-04-01"),
        expect_member_additions: false,
        owner_self_contact_local_id: None,
        owner_encapsulation_public_key_b64: None,
    }
}

pub(super) fn build_v10_memory_source(
    seed_json: String,
    assets: &[(&str, Vec<u8>)],
) -> MemoryAssetSource {
    let expectations = r#"{"schemaVersion":10}"#.to_owned();
    let mut files = vec![
        json!({
            "path": "tearleads/seed.json",
            "bytes": seed_json.len(),
            "sha256": seed_digest_str(&seed_json),
        }),
        json!({
            "path": "tearleads/expectations.json",
            "bytes": expectations.len(),
            "sha256": seed_digest_str(&expectations),
        }),
    ];
    let mut src = MemoryAssetSource::new();
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert("tearleads/expectations.json", expectations.into_bytes());
    for (name, bytes) in assets {
        let path = format!("tearleads/{name}");
        files.push(json!({
            "path": path,
            "bytes": bytes.len(),
            "sha256": seed_digest_bytes(bytes),
        }));
        src.insert(&path, bytes.clone());
    }
    let manifest = json!({ "files": files }).to_string();
    src.insert("manifest.json", manifest.into_bytes());
    src
}

pub(super) fn v9_folder_record(
    id: &str,
    parent_id: &str,
    display_name: Option<&str>,
    metadata_document_id: Option<String>,
    local_at: &str,
    server_at: Option<&str>,
) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: Some(parent_id.to_owned()),
        system_slot: None,
        metadata_document_id,
        effective_access_level: "admin".to_owned(),
        display_name: display_name.map(str::to_owned),
        icon: None,
        root_lane_member: false,
        local_created_at: local_at.to_owned(),
        local_updated_at: local_at.to_owned(),
        server_created_at: server_at.map(str::to_owned),
        server_updated_at: server_at.map(str::to_owned),
    }
}

pub(super) fn v9_base_doc_record(
    app_kind: &str,
    local_id: &str,
    document_id: Option<String>,
    vv: String,
    updated_at: &str,
) -> DocumentRecord {
    DocumentRecord {
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        document_id,
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: "admin".to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: vv,
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: updated_at.to_owned(),
    }
}

pub(super) fn save_v9_doc_checkpoint(
    db: &mut impl StoragePort,
    app_kind: &str,
    local_id: &str,
    doc: &LoroDoc,
    revision: &str,
    updated_at: &str,
) -> String {
    let snap = export_full_history_snapshot(doc).unwrap();
    let vv = encode_version_vector(doc);
    assert!(
        save_history_checkpoint_cas(
            db,
            &DocumentHistoryCheckpoint {
                app_kind: app_kind.to_owned(),
                local_id: local_id.to_owned(),
                snapshot: encode_base64(&snap),
                end_version_vector: vv.clone(),
                revision: revision.to_owned(),
                updated_at: updated_at.to_owned(),
            },
            None,
        )
        .unwrap()
    );
    vv
}

pub(super) fn apply_v9_session_edit(
    db: &mut impl StoragePort,
    local_id: &str,
    container_id: &str,
    peer_id: u8,
    edit: &DocumentSessionEdit,
) {
    let mut mgr = DocumentSessionManager::new();
    let mut rng = TestRng(peer_id);
    let mut opts = OpenDocumentSessionOptions::new(
        local_id.to_owned(),
        u64::from(peer_id),
        "2026-04-02T00:00:00.000Z",
    );
    opts.container_id = Some(container_id.to_owned());
    opts.organization_id = Some("org-1".to_owned());
    let _ = mgr.open_session(db, &mut rng, &opts).unwrap();
    let _ = mgr
        .apply_edit(
            db,
            &mut rng,
            local_id,
            edit,
            DocumentSessionCommitMode::Immediate,
            "2026-04-02T00:00:01.000Z",
        )
        .unwrap();
}

pub(super) fn read_container_meta_string(
    db: &mut impl StoragePort,
    folder_id: &str,
    field: &str,
) -> Option<String> {
    let recon =
        reconstruct_document_from_storage(db, CONTAINER_METADATA_APP_KIND, folder_id, 1).unwrap();
    match recon.doc.get_map("container").get(field) {
        Some(loro::ValueOrContainer::Value(loro::LoroValue::String(s))) => Some((*s).clone()),
        _ => None,
    }
}

pub(super) fn delete_attachment_projection(
    db: &mut impl StoragePort,
    local_id: &str,
    slot_id: &str,
) {
    let _ = db
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "document_attachment_blob_projection" WHERE local_id = ?1 AND slot_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(slot_id.to_owned()),
            ],
        })
        .unwrap();
}
