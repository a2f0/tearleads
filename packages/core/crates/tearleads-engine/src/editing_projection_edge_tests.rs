//! Edge-case tests for container metadata tail reconstruction,
//! `LocalProjectionCoordinator` stale-link pruning, and `list_recovery_folders`
//! organization scoping.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin,
    append_history_updates, save_history_checkpoint_cas,
};
use tearleads_core::canonical::StringMap;

use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_all_updates,
    export_updates_since,
};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, ContainerProjectionDelta, DocumentSessionManager,
    LocalProjectionCoordinator, OpenDocumentSessionOptions, ProjectionDocumentSummary,
    list_recovery_folders, load_container_projection_nodes, set_container_primary_document,
};
use crate::sync::RecordWriter;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

fn insert_container(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    id: &str,
    org: &str,
    name: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    upsert_container(
        conn,
        &ContainerRecord {
            id: id.to_owned(),
            organization_id: org.to_owned(),
            parent_id: None,
            metadata_document_id: Some(format!("meta-{id}")),
            system_slot: None,
            display_name: Some(name.to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: true,
            local_created_at: "2026-04-01T00:00:00Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00Z".to_owned(),
            server_created_at: Some("2026-04-01T00:00:00Z".to_owned()),
            server_updated_at: Some("2026-04-01T00:00:00Z".to_owned()),
        },
    )?;
    Ok(())
}

fn seed_metadata_checkpoint_and_tail(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
) -> Result<(), Box<dyn std::error::Error>> {
    let meta = create_document_with_peer_id(801)?;
    meta.get_map("container").insert("name", "Tail Name")?;
    meta.commit();
    let cp_vv = encode_version_vector(&meta);
    let cp_bytes = export_all_updates(&meta)?;

    meta.get_map("container").insert("icon", "lucide:star")?;
    meta.get_map("container")
        .insert("primaryDocumentId", "srv-1")?;
    meta.commit();
    let tail_delta = export_updates_since(&meta, Some(&cp_vv))?;
    let end_vv = encode_version_vector(&meta);

    let _ = upsert_document(
        conn,
        &DocumentRecord {
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: "c-tail".to_owned(),
            document_id: Some("meta-c-tail".to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: None,
            pending_base_version: Some(end_vv.clone()),
            pull_continuation: None,
            peer_salt: None,
            committed_version: Some(end_vv.clone()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: end_vv,
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )?;
    let _ = save_history_checkpoint_cas(
        conn,
        &DocumentHistoryCheckpoint {
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: "c-tail".to_owned(),
            snapshot: encode_base64(&cp_bytes),
            end_version_vector: cp_vv,
            revision: "rev-0".to_owned(),
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
        None,
    )?;
    append_history_updates(
        conn,
        &[DocumentHistoryUpdate {
            id: "remote:meta-tail-1".to_owned(),
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: "c-tail".to_owned(),
            update_data: encode_base64(&tail_delta),
            created_at: "2026-04-01T00:00:01Z".to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )?;
    Ok(())
}

#[test]
fn metadata_tail_rows_preserved_by_primary_doc_container_load_and_recovery()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-meta-tail");
    let mut conn = open_chacha_db(&dir, "meta-tail.db", 0x41);
    let mut rng = TestRng(51);
    insert_container(&mut conn, "c-tail", "org-1", "Initial")?;

    let mut mgr = DocumentSessionManager::new();
    for (lid, srv_id) in [("doc-1", "srv-1"), ("doc-2", "srv-2")] {
        let mut opts = OpenDocumentSessionOptions::new(lid, 610, "2026-04-01T00:00:00Z");
        opts.document_id = Some(srv_id.to_owned());
        opts.container_id = Some("c-tail".to_owned());
        opts.create_if_missing = true;
        opts.initial_text = Some(format!("Doc {lid}"));
        let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;
        replace_document_container_links(&mut conn, srv_id, &["c-tail"], "2026-04-01T00:00:00Z")?;
    }
    seed_metadata_checkpoint_and_tail(&mut conn)?;

    // 1. load_container_projection_nodes reads primaryDocumentId from settled tail!
    let nodes = load_container_projection_nodes(&mut conn)?;
    let node = nodes
        .iter()
        .find(|n| n.id == "c-tail")
        .ok_or("missing node")?;
    assert_eq!(node.primary_document_id.as_deref(), Some("srv-1"));

    // 2. set_container_primary_document with SAME peer_id (801) reconstructs tail,
    // preserves "icon", advances past peer 801's counter, and wins LWW with "srv-2"!
    let updated = set_container_primary_document(
        &mut conn,
        &mut rng,
        "c-tail",
        Some("srv-2"),
        &RecordWriter {
            peer_id: 801,
            new_row_salt: None,
        },
        "2026-04-01T00:05:00Z",
    )?;
    assert_eq!(updated.primary_document_id.as_deref(), Some("srv-2"));

    // 3. Move c-tail to dormant_container_metadata (and append one more tail update
    // renaming it to "Recovered Via Tail") and confirm list_recovery_folders reads tail!
    let _ = conn.exec(&SqlQuery {
        sql: r#"DELETE FROM "containers" WHERE id = 'c-tail'"#.to_owned(),
        bindings: Vec::new(),
    })?;
    let _ = conn.exec(&SqlQuery {
        sql:
            r#"INSERT INTO "dormant_container_metadata" (container_id, organization_id, retained_at)
                VALUES ('c-tail', 'org-1', '2026-04-01T00:06:00Z')"#
                .to_owned(),
        bindings: Vec::new(),
    })?;
    let reconstructed = crate::sync::tail_settlement::reconstruct_document_from_storage(
        &mut conn,
        CONTAINER_METADATA_APP_KIND,
        "c-tail",
        802,
    )?;
    let pre_rename_vv = encode_version_vector(&reconstructed.doc);
    reconstructed
        .doc
        .get_map("container")
        .insert("name", "Recovered Via Tail")?;
    reconstructed.doc.commit();
    let rename_delta = export_updates_since(&reconstructed.doc, Some(&pre_rename_vv))?;
    append_history_updates(
        &mut conn,
        &[DocumentHistoryUpdate {
            id: "remote:meta-tail-2".to_owned(),
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: "c-tail".to_owned(),
            update_data: encode_base64(&rename_delta),
            created_at: "2026-04-01T00:06:01Z".to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )?;
    let recovered = list_recovery_folders(&mut conn, Some("org-1"), None)?;
    let rf = recovered.first().ok_or("missing recovery folder")?;
    assert_eq!(rf.name, "Recovered Via Tail");
    assert_eq!(rf.icon.as_deref(), Some("lucide:star"));
    assert_eq!(rf.primary_document_id.as_deref(), Some("srv-2"));
    Ok(())
}

#[test]
fn list_recovery_folders_scopes_by_active_accessible_and_detached_orgs()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-recovery-scope");
    let mut conn = open_chacha_db(&dir, "rec-scope.db", 0x42);

    for (cid, org) in [
        ("c-active", "org-active"),
        ("c-other-acc", "org-other"),
        ("c-detached", "org-detached"),
    ] {
        let _ = conn.exec(&SqlQuery {
            sql: format!(
                r#"INSERT INTO "dormant_container_metadata"
                   (container_id, organization_id, retained_at)
                   VALUES ('{cid}', '{org}', '2026-04-01T00:00:00Z')"#
            ),
            bindings: Vec::new(),
        })?;
    }

    // 1. Neither active nor accessible -> empty.
    assert_eq!(list_recovery_folders(&mut conn, None, None)?, Vec::new());

    // 2. Active only -> only active org's folders.
    let active_only: Vec<String> = list_recovery_folders(&mut conn, Some("org-active"), None)?
        .into_iter()
        .map(|f| f.container_id)
        .collect();
    assert_eq!(active_only, vec!["c-active"]);

    // 3. Active + accessible ([org-active, org-other]) -> active + detached (excludes other accessible org).
    let accessible = vec!["org-active".to_owned(), "org-other".to_owned()];
    let active_and_detached: Vec<String> =
        list_recovery_folders(&mut conn, Some("org-active"), Some(&accessible))?
            .into_iter()
            .map(|f| f.container_id)
            .collect();
    assert_eq!(active_and_detached, vec!["c-active", "c-detached"]);

    // 4. Accessible only (no active org) -> detached orgs only.
    let detached_only: Vec<String> = list_recovery_folders(&mut conn, None, Some(&accessible))?
        .into_iter()
        .map(|f| f.container_id)
        .collect();
    assert_eq!(detached_only, vec!["c-detached"]);
    Ok(())
}

fn summary(local_id: &str, doc_id: &str, container_id: &str) -> ProjectionDocumentSummary {
    ProjectionDocumentSummary {
        local_id: local_id.to_owned(),
        document_id: Some(doc_id.to_owned()),
        container_id: Some(container_id.to_owned()),
        organization_id: Some("org-1".to_owned()),
        document_kind: "note".to_owned(),
        icon: None,
        title: local_id.to_owned(),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
        access_state_hash: None,
        effective_access_level: "admin".to_owned(),
        hydrated: true,
    }
}

#[test]
fn apply_reconciled_prunes_stale_links_when_documents_drop_out_of_delta() {
    let mut coord = LocalProjectionCoordinator::new();
    let rev = coord.document_revision();

    // Seed c-1 with doc-a (linked only in c-1) and doc-shared (linked in c-1 and c-2).
    assert!(coord.apply_reconciled(ContainerProjectionDelta {
        container_id: "c-1".to_owned(),
        document_summaries: vec![
            summary("l-a", "srv-a", "c-1"),
            summary("l-shared", "srv-shared", "c-1"),
        ],
        linked_container_ids_by_document_id: StringMap::from([
            ("srv-a".to_owned(), vec!["c-1".to_owned()]),
            (
                "srv-shared".to_owned(),
                vec!["c-1".to_owned(), "c-2".to_owned()],
            ),
        ]),
        captured_revision: rev,
    }));
    assert!(coord.apply_reconciled(ContainerProjectionDelta {
        container_id: "c-2".to_owned(),
        document_summaries: vec![summary("l-shared", "srv-shared", "c-2")],
        linked_container_ids_by_document_id: StringMap::from([(
            "srv-shared".to_owned(),
            vec!["c-1".to_owned(), "c-2".to_owned()],
        )]),
        captured_revision: rev,
    }));

    // Reconcile c-1 as now empty: srv-a must be removed completely, and srv-shared
    // must drop "c-1" while retaining "c-2"!
    assert!(coord.apply_reconciled(ContainerProjectionDelta {
        container_id: "c-1".to_owned(),
        document_summaries: Vec::new(),
        linked_container_ids_by_document_id: StringMap::new(),
        captured_revision: rev,
    }));
    let snap = coord.snapshot();
    assert!(
        !snap
            .linked_container_ids_by_document_id
            .contains_key("srv-a")
    );
    assert_eq!(
        snap.linked_container_ids_by_document_id
            .get("srv-shared")
            .cloned(),
        Some(vec!["c-2".to_owned()])
    );
}

#[test]
fn reopen_existing_session_ignores_caller_container_override()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-reopen-placement");
    let mut conn = open_chacha_db(&dir, "placement.db", 0x43);
    let mut rng = TestRng(53);
    insert_container(&mut conn, "c-orig", "org-1", "Original")?;
    insert_container(&mut conn, "c-other", "org-1", "Other")?;

    let mut mgr = DocumentSessionManager::new();
    let mut create_opts = OpenDocumentSessionOptions::new("doc-place", 620, "2026-04-01T00:00:00Z");
    create_opts.container_id = Some("c-orig".to_owned());
    create_opts.create_if_missing = true;
    create_opts.initial_text = Some("Stored in c-orig".to_owned());
    let _ = mgr.open_session(&mut conn, &mut rng, &create_opts)?;
    assert!(mgr.close_session("doc-place"));

    let mut reopen_opts = OpenDocumentSessionOptions::new("doc-place", 620, "2026-04-01T00:01:00Z");
    reopen_opts.container_id = Some("c-other".to_owned());
    reopen_opts.create_if_missing = false;
    let reopened = mgr.open_session(&mut conn, &mut rng, &reopen_opts)?;
    assert_eq!(reopened.container_id.as_deref(), Some("c-orig"));

    let edited = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-place",
        &crate::editing::DocumentSessionEdit::SetText {
            text: "Updated still in c-orig".to_owned(),
        },
        crate::editing::DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:02:00Z",
    )?;
    assert_eq!(edited.container_id.as_deref(), Some("c-orig"));
    let proj = tearleads_client::repos::documents::get_document_projection(&mut conn, "doc-place")?
        .ok_or("missing projection")?;
    assert_eq!(proj.container_id.as_deref(), Some("c-orig"));
    Ok(())
}

struct FailOnSavepointStorage<'a, S: tearleads_client::ports::StoragePort> {
    inner: &'a mut S,
}

impl<S: tearleads_client::ports::StoragePort> tearleads_client::ports::StoragePort
    for FailOnSavepointStorage<'_, S>
{
    fn exec(
        &mut self,
        query: &SqlQuery,
    ) -> Result<tearleads_client::ports::SqlQueryResult, tearleads_client::ports::PortError> {
        if query.sql.contains("doc_session_commit") {
            return Err(tearleads_client::ports::PortError::Busy(
                "simulated flush failure".to_owned(),
            ));
        }
        self.inner.exec(query)
    }

    fn exec_many(
        &mut self,
        sql: &str,
        rows: &[Vec<tearleads_client::ports::SqlValue>],
    ) -> Result<u64, tearleads_client::ports::PortError> {
        self.inner.exec_many(sql, rows)
    }
}

#[test]
fn reconcile_deleted_containers_keeps_session_open_when_flush_fails()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-del-flush-fail");
    let mut conn = open_chacha_db(&dir, "del-flush-fail.db", 0x44);
    let mut rng = TestRng(59);
    insert_container(&mut conn, "c-del", "org-1", "Delete Me")?;

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-dirty", 630, "2026-04-01T00:00:00Z");
    opts.container_id = Some("c-del".to_owned());
    opts.create_if_missing = true;
    opts.initial_text = Some("Base".to_owned());
    let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;
    let _ = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-dirty",
        &crate::editing::DocumentSessionEdit::SetText {
            text: "Unsaved critical edits".to_owned(),
        },
        crate::editing::DocumentSessionCommitMode::StageOnly,
        "2026-04-01T00:01:00Z",
    )?;

    let deleted = std::collections::BTreeSet::from(["c-del".to_owned()]);
    let mut failing = FailOnSavepointStorage { inner: &mut conn };
    let failures =
        mgr.reconcile_deleted_containers(&mut failing, &mut rng, &deleted, "2026-04-01T00:02:00Z");
    assert_eq!(failures.len(), 1);
    assert_eq!(
        failures.first().map(|(lid, _)| lid.as_str()),
        Some("doc-dirty")
    );
    assert!(mgr.is_open("doc-dirty"));
    assert!(
        mgr.get("doc-dirty")
            .is_some_and(crate::editing::DocumentSession::unsaved_local_edits)
    );
    Ok(())
}
