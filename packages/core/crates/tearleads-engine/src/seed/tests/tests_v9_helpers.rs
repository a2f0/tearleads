//! Shared fixture harness and builders for `seed::tests_v9*` local tests.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use loro::LoroDoc;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, replace_document_container_links,
    upsert_document,
};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::MemoryBlobStore;
use crate::crdt::document_shape::{initialize_document_kind, write_structured_fields};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector,
    export_full_history_snapshot,
};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit,
    DocumentSessionManager, OpenDocumentSessionOptions,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::deterministic::{seed_folder_id, seed_system_container_id};
use super::runner::{
    LocalSeedSyncMode, SeedContinuityLocalInput, SeedContinuityLocalReport, seed_continuity_local,
};
use super::spec::MemoryAssetSource;
use super::verify::{VerifySeedLocalInput, VerifySeedReport, verify_seed_local};

pub(super) struct V9LocalHarness {
    pub(super) db: NativeSqliteConnection,
    pub(super) blobs: MemoryBlobStore,
    pub(super) clock: FixedClock,
    pub(super) contacts_id: String,
    // Keep `_dir` last so `db` closes before `TempTestDir::drop` removes it.
    pub(super) _dir: TempTestDir,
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
                db,
                blobs: MemoryBlobStore::new(),
                clock: FixedClock(1_775_001_600_000),
                contacts_id,
                _dir: dir,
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
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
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

pub(super) fn v9_owner_local_input<'a>(
    key: &'a [u8; 32],
    enc_key: Option<&'a [u8; 32]>,
) -> SeedContinuityLocalInput<'a> {
    SeedContinuityLocalInput {
        writer_user_id: "user-owner",
        epoch1_user_encryption_secret_key: enc_key.map(<[u8; 32]>::as_slice),
        runtime_peer_seed: None,
        ..v9_local_input(key, "")
    }
}

pub(super) fn v9_owner_verify_input<'a>(
    key: &'a [u8; 32],
    enc_key: Option<&'a [u8; 32]>,
) -> VerifySeedLocalInput<'a> {
    VerifySeedLocalInput {
        writer_user_id: "user-owner",
        epoch1_user_encryption_secret_key: enc_key.map(<[u8; 32]>::as_slice),
        ..v9_verify_input(key)
    }
}

pub(super) fn v9_self_local_input<'a>(
    key: &'a [u8; 32],
    self_local: &'a str,
    enc_pub_b64: Option<&'a str>,
    peer_seed: &'a str,
) -> SeedContinuityLocalInput<'a> {
    SeedContinuityLocalInput {
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: enc_pub_b64,
        ..v9_local_input(key, peer_seed)
    }
}

pub(super) fn v9_self_verify_input<'a>(
    key: &'a [u8; 32],
    self_local: &'a str,
    enc_pub_b64: Option<&'a str>,
) -> VerifySeedLocalInput<'a> {
    VerifySeedLocalInput {
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: enc_pub_b64,
        ..v9_verify_input(key)
    }
}

pub(super) fn seed_v8_family_folder(
    db: &mut impl StoragePort,
    key: &[u8; 32],
    metadata_document_id: Option<String>,
    server_at: Option<&str>,
) -> String {
    let family_id = seed_folder_id(key, "root-1", "Family").unwrap();
    upsert_container(
        db,
        &v9_folder_record(
            &family_id,
            "root-1",
            Some("Family"),
            metadata_document_id,
            "2026-01-01T00:00:00.000Z",
            server_at,
        ),
    )
    .unwrap();
    family_id
}

pub(super) fn build_v10_memory_source(
    seed_json: String,
    assets: &[(&str, Vec<u8>)],
) -> MemoryAssetSource {
    let mut src = MemoryAssetSource::new();
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert(
        "tearleads/expectations.json",
        br#"{"schemaVersion":10}"#.to_vec(),
    );
    for (name, bytes) in assets {
        src.insert(format!("tearleads/{name}"), bytes.clone());
    }
    src.build_and_insert_manifest();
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
) {
    let snap = export_full_history_snapshot(doc).unwrap();
    let vv = encode_version_vector(doc);
    assert!(
        save_history_checkpoint_cas(
            db,
            &DocumentHistoryCheckpoint {
                app_kind: app_kind.to_owned(),
                local_id: local_id.to_owned(),
                snapshot: encode_base64(&snap),
                end_version_vector: vv,
                revision: revision.to_owned(),
                updated_at: updated_at.to_owned(),
            },
            None,
        )
        .unwrap()
    );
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

pub(super) fn seed_v9_remote_doc(
    db: &mut impl StoragePort,
    doc_kind: &str,
    local_id: &str,
    doc_id: &str,
    container_id: Option<&str>,
    peer_id: u64,
    fields: &[(&str, &str)],
) {
    let doc = create_document_with_peer_id(peer_id).unwrap();
    initialize_document_kind(&doc, doc_kind).unwrap();
    let initial = StringMap::from_pairs(
        fields
            .iter()
            .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned()))),
    );
    write_structured_fields(&doc, &initial).unwrap();
    doc.commit();
    let vv = encode_version_vector(&doc);
    let mut rec = v9_base_doc_record(
        "documents",
        local_id,
        Some(doc_id.to_owned()),
        vv,
        "2026-03-01T00:00:00.000Z",
    );
    rec.access_state_hash = Some("manifest-hash-1".to_owned());
    rec.peer_salt = Some("salt".to_owned());
    upsert_document(db, &rec).unwrap();
    save_v9_doc_checkpoint(
        db,
        "documents",
        local_id,
        &doc,
        "remote-v1",
        "2026-03-01T00:00:00.000Z",
    );
    if let Some(cid) = container_id {
        let _ = materialize_document_projections(
            db,
            &doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: Some(doc_id),
                container_id: Some(cid),
                organization_id: Some("org-1"),
                icon: None,
                updated_at: "2026-03-01T00:00:00.000Z",
            },
        )
        .unwrap();
        replace_document_container_links(db, local_id, &[cid], "2026-03-01T00:00:00.000Z").unwrap();
    }
}

pub(super) fn mark_doc_remotely_purged(db: &mut impl StoragePort, local_id: &str) {
    let mut purged_row = get_document(db, "documents", local_id).unwrap().unwrap();
    purged_row.sync_failure = DocumentSyncFailure::RemotelyPurged {
        message: "purged".to_owned(),
        attempted_at: "2026-04-01T00:00:00.000Z".to_owned(),
    };
    upsert_document(db, &purged_row).unwrap();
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
