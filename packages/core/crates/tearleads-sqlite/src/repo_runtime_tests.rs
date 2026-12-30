#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::blob_thumbnails::{
    BlobThumbnailRecord, BlobThumbnailStatus, delete_blob_thumbnail, get_blob_thumbnail,
    list_blob_thumbnail_keys, record_blob_thumbnail,
};
use tearleads_client::repos::document_runtime::{
    DocumentLoroWindow, IntentLinkOperation, LoroWindowKind, delete_document_loro_state,
    delete_own_loro_window, forget_attachment_slots, get_loro_isolation, list_foreign_loro_windows,
    list_intent_link_targets, mark_loro_windows_not_counting, record_attachment_slots,
    rekey_intent_link_targets, replace_intent_link_targets, restore_attachment_slots,
    set_loro_isolation, write_loro_window,
};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentRecord, DocumentSyncFailure, upsert_document,
    upsert_document_projection,
};
use tearleads_client::schema::{all_tables, ensure_full_database_schema};

use crate::NativeSqliteConnection;

fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

#[test]
fn document_loro_windows_intent_targets_and_attachment_slots() {
    let mut db = open_db();
    let read_win = DocumentLoroWindow {
        app_kind: "documents".to_owned(),
        local_id: "loc-1".to_owned(),
        lifetime_id: "life-a".to_owned(),
        window_id: "win-1".to_owned(),
        document_id: "doc-1".to_owned(),
        update_ids: r#"["u1"]"#.to_owned(),
        counts: true,
        judge: "j1".to_owned(),
        opened_at: "t1".to_owned(),
        kind: LoroWindowKind::Read,
    };
    assert!(write_loro_window(&mut db, &read_win).unwrap());
    let mut hist_win = read_win.clone();
    hist_win.window_id = "win-hist".to_owned();
    hist_win.kind = LoroWindowKind::History;
    assert!(!write_loro_window(&mut db, &hist_win).unwrap());

    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "document_loro_windows" SET kind = 'alien'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let foreign = list_foreign_loro_windows(&mut db, "documents", "loc-1", "life-b").unwrap();
    assert_eq!(foreign.len(), 1);
    assert!(!foreign[0].counts);
    assert_eq!(foreign[0].kind, LoroWindowKind::Read);
    assert_eq!(
        mark_loro_windows_not_counting(&mut db, "life-a").unwrap(),
        1
    );
    assert!(delete_own_loro_window(&mut db, "documents", "loc-1", "life-a", "win-1").unwrap());

    set_loro_isolation(&mut db, "documents", "loc-1", Some(("doc-1", r#"["u9"]"#))).unwrap();
    assert_eq!(
        get_loro_isolation(&mut db, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .suspects,
        r#"["u9"]"#
    );
    delete_document_loro_state(&mut db, "documents", &["loc-1".to_owned()]).unwrap();
    assert!(
        get_loro_isolation(&mut db, "documents", "loc-1")
            .unwrap()
            .is_none()
    );
}

#[test]
fn intent_link_targets_and_recorded_attachment_slots() {
    let mut db = open_db();
    replace_intent_link_targets(
        &mut db,
        "int-old",
        "int-new",
        &[
            (IntentLinkOperation::Link, "ctr-1".to_owned()),
            (IntentLinkOperation::Unlink, "ctr-2".to_owned()),
        ],
    )
    .unwrap();
    assert_eq!(
        rekey_intent_link_targets(&mut db, "int-new", "int-final").unwrap(),
        2
    );
    let grouped = list_intent_link_targets(&mut db, &["int-final".to_owned()]).unwrap();
    assert_eq!(grouped.get("int-final").unwrap().len(), 2);

    assert!(
        !record_attachment_slots(
            &mut db,
            "documents",
            "loc-1",
            "doc-1",
            &["s1".to_owned()],
            "t1",
        )
        .unwrap()
    );
    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: "loc-1".to_owned(),
            document_id: Some("doc-1".to_owned()),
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
            updated_at: "t1".to_owned(),
        },
    )
    .unwrap();
    upsert_document_projection(
        &mut db,
        &DocumentProjectionRecord {
            local_id: "loc-1".to_owned(),
            document_id: Some("doc-1".to_owned()),
            container_id: None,
            organization_id: None,
            document_kind: "note".to_owned(),
            icon: None,
            title: "t".to_owned(),
            updated_at: "t1".to_owned(),
        },
        "",
        None,
    )
    .unwrap();
    assert!(
        record_attachment_slots(
            &mut db,
            "documents",
            "loc-1",
            "doc-1",
            &["s2".to_owned(), "s1".to_owned()],
            "t1",
        )
        .unwrap()
    );
    assert_eq!(
        restore_attachment_slots(&mut db, "documents", "loc-1", "doc-1").unwrap(),
        vec!["s1".to_owned(), "s2".to_owned()]
    );
    assert_eq!(
        forget_attachment_slots(&mut db, "documents", "loc-1", &["s1".to_owned()]).unwrap(),
        1
    );
}

#[test]
fn blob_thumbnails_record_replace_read_and_delete() {
    let mut db = open_db();
    assert_eq!(get_blob_thumbnail(&mut db, "photo").unwrap(), None);

    let unrenderable = BlobThumbnailRecord {
        storage_key: "photo".to_owned(),
        status: BlobThumbnailStatus::Unrenderable,
        mime_type: None,
        renderer_version: 1,
        attempt_count: 0,
        next_retry_at_ms: None,
    };
    record_blob_thumbnail(&mut db, &unrenderable).unwrap();
    assert_eq!(
        get_blob_thumbnail(&mut db, "photo").unwrap(),
        Some(unrenderable)
    );

    let ready = BlobThumbnailRecord {
        storage_key: "photo".to_owned(),
        status: BlobThumbnailStatus::Ready,
        mime_type: Some("image/webp".to_owned()),
        renderer_version: 1,
        attempt_count: 0,
        next_retry_at_ms: None,
    };
    record_blob_thumbnail(&mut db, &ready).unwrap();
    assert_eq!(get_blob_thumbnail(&mut db, "photo").unwrap(), Some(ready));

    assert_eq!(list_blob_thumbnail_keys(&mut db).unwrap(), vec!["photo"]);
    assert!(delete_blob_thumbnail(&mut db, "photo").unwrap());
    assert!(!delete_blob_thumbnail(&mut db, "photo").unwrap());
    assert_eq!(get_blob_thumbnail(&mut db, "photo").unwrap(), None);
}

const EXPECTED_COVERED_TABLES: &[&str] = &[
    // schema/migrations.rs (1)
    "local_schema_migrations",
    // schema/repairs.rs (1)
    "local_repairs",
    // repos/attachments.rs (2)
    "document_attachment_blob_projection",
    "document_pending_attachments",
    // repos/provenance/blob_attribution.rs + container_attribution.rs (2)
    "blob_verified_attribution",
    "container_verified_attribution",
    // repos/blob_thumbnails.rs (1)
    "blob_thumbnails",
    // repos/calendar.rs (4)
    "document_calendar_index",
    "document_calendar_items",
    "document_calendar_items_fts_trigram",
    "document_calendar_items_fts_word",
    // repos/document_attribution.rs (1)
    "document_verified_attribution",
    // repos/document_avatar_projection.rs (1)
    "document_avatar_projection",
    // repos/checkpoints.rs (3)
    "access_manifest_checkpoints",
    "document_purge_checkpoints",
    "principal_policy_checkpoints",
    // repos/container_restorations.rs (1)
    "container_restorations",
    // repos/containers.rs + containers_removal.rs (5)
    "container_hydration_tombstones",
    "containers",
    "personal_root_proofs",
    "superseded_container_bindings",
    "verified_session_roots",
    // repos/container_roles.rs (1)
    "container_role_claims",
    // repos/refuted_container_roles.rs (1)
    "refuted_container_roles",
    // repos/tombstone_holds.rs (1)
    "container_document_tombstone_holds",
    // repos/transparency_pins.rs (1)
    "transparency_log_pins",
    // repos/container_reconcile.rs + dormant_metadata.rs (3)
    "container_metadata_revalidations",
    "dormant_container_metadata",
    "dormant_metadata_sweep_requests",
    // repos/device_enrollments.rs + devices/own_device_labels.rs (3)
    "own_device_labels",
    "pending_personal_org_rotations",
    "user_device_enrollments",
    // repos/document_discovery.rs + document_discovery_heads.rs (4)
    "document_discovery_heads",
    "document_discovery_sequence",
    "document_listing_revalidations",
    "pending_document_discoveries",
    // repos/document_runtime.rs + document_loro.rs (4)
    "document_intent_link_targets",
    "document_loro_isolation",
    "document_loro_windows",
    "document_recorded_attachment_slots",
    // repos/documents.rs + document_projections.rs (5)
    "contact_projection",
    "document_container_projection",
    "document_projection",
    "document_projection_text",
    "documents",
    // repos/history.rs (2)
    "document_history_checkpoints",
    "document_history_updates",
    // repos/identity_pins.rs + org_identity_pins.rs (3)
    "organization_observed_identity_pins",
    "trusted_user_identity_pins",
    "user_device_chain_checkpoints",
    // repos/incidents.rs (1)
    "security_incidents",
    // repos/intents.rs (1)
    "local_intents",
    // repos/listed_places.rs (1)
    "container_listed_places",
    // repos/local_sync_notices.rs (2)
    "folders_left_out",
    "local_sync_notices",
    // repos/key_looks.rs (1)
    "organization_key_looks",
    // repos/group_names.rs (1)
    "organization_group_names",
    // repos/leave_request_checks.rs (1)
    "organization_leave_request_checks",
    // repos/restored_checkpoints.rs (1)
    "restored_checkpoints",
    // repos/org_anchors.rs (2)
    "organization_founders",
    "principal_grant_retirements",
    // repos/org_ops.rs + org_data_usage.rs (4)
    "organization_data_usage_snapshots",
    "organization_provisioning_attempts",
    "organization_sync_pauses",
    "organization_sync_resume_resets",
    // repos/org_read_model*.rs (7)
    "organization_presentation_denials",
    "organization_read_model_container_grants",
    "organization_read_model_directory_users",
    "organization_read_model_group_members",
    "organization_read_model_groups",
    "organization_read_model_requesters",
    "organization_read_model_state",
    // repos/principal_history*.rs + organization_directories.rs + principal_key_archive.rs (6)
    "organization_policy_directories",
    "principal_history_entries",
    "principal_history_nodes",
    "principal_history_prefixes",
    "principal_history_stages",
    "principal_key_envelope_archive",
    // repos/principal_policy*.rs (3)
    "principal_mutation_journal",
    "principal_policy_bundle_references",
    "principal_policy_bundles",
    // repos/search.rs (6)
    "container_search_content",
    "container_search_fts_trigram",
    "container_search_fts_word",
    "document_search_content",
    "document_search_fts_trigram",
    "document_search_fts_word",
    // repos/typed_places.rs (2)
    "container_signed_places",
    "document_typed_places",
    // repos/unused_files.rs (1)
    "document_orphan_blob_reclaims",
    // repos/verdicts.rs (3)
    "document_peer_preemptions",
    "document_sync_progress",
    "document_void_updates",
    // repos/verified_manifests.rs (1)
    "verified_access_manifest_bundles",
    // repos/watermarks.rs (2)
    "container_sync_watermarks",
    "document_lane_revalidations",
];

fn file_references_table_in_sql(source: &str, table: &str) -> bool {
    let quoted = format!("\"{table}\"");
    for kw in ["FROM", "INTO", "UPDATE", "JOIN"] {
        let mut search = source;
        while let Some(pos) = search.find(kw) {
            let after_kw = &search[pos + kw.len()..];
            let trimmed = after_kw.trim_start();
            if trimmed.starts_with(&quoted) {
                return true;
            }
            search = after_kw;
        }
    }
    // FTS5 virtual tables (`*_fts_word` / `*_fts_trigram`) are iterated into
    // parameterized SQL templates (`FROM "{table}"` / `INTO "{table}"`).
    table.contains("_fts_")
        && source.contains(&quoted)
        && (source.contains("FROM \"{") || source.contains("INTO \"{"))
}

fn collect_rs_files(dir: &std::path::Path, out: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
            out.push(std::fs::read_to_string(&path).unwrap());
        }
    }
}

#[test]
fn all_canonical_sqlite_tables_have_rust_repository_coverage() {
    let covered: BTreeSet<&str> = EXPECTED_COVERED_TABLES.iter().copied().collect();
    let canonical: BTreeSet<&str> = all_tables().into_iter().map(|t| t.name).collect();
    assert_eq!(canonical.len(), 96);
    assert_eq!(
        covered, canonical,
        "every canonical SQLite table must be owned by a Rust repository"
    );

    // Also verify every canonical table but the two that the schema owns appears in a SQL
    // `FROM`/`INTO`/`UPDATE`/`JOIN` clause inside `tearleads-client/src/repos/**/*.rs`.
    let repos_dir =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tearleads-client/src/repos");
    let mut repo_files = Vec::new();
    collect_rs_files(&repos_dir, &mut repo_files);
    let missing_in_sql: Vec<&str> = canonical
        .iter()
        .copied()
        .filter(|table| {
            !["local_schema_migrations", "local_repairs"].contains(table)
                && !repo_files
                    .iter()
                    .any(|src| file_references_table_in_sql(src, table))
        })
        .collect();
    assert_eq!(
        missing_in_sql,
        Vec::<&str>::new(),
        "every canonical table must be referenced by a Rust repository SQL statement"
    );
}
