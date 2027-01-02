//! Edge-case tests for container metadata tail reconstruction, and for the
//! organizations that `list_recovery_folders` covers.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    DocumentRecord, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{append_history_updates, save_history_checkpoint_cas};

use super::session_fixture::{
    EditingDevice, TestResult, checkpoint, note_in, pulled_update, set_text,
};
use crate::crdt::{
    create_document_with_peer_id, encode_version_vector, export_all_updates, export_updates_since,
};
use crate::editing::local_projection_queries::container_node_from_record;
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, OpenDocumentSessionOptions, list_recovery_folders,
    set_container_primary_document,
};
use crate::sync::RecordWriter;
use crate::test_support::{TempTestDir, open_chacha_db, seed_container, synced_document};

fn seed_metadata_checkpoint_and_tail(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
) -> TestResult {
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
            effective_access_level: "admin".to_owned(),
            pending_base_version: Some(end_vv.clone()),
            committed_version: Some(end_vv.clone()),
            snapshot_end_version: end_vv,
            ..synced_document(CONTAINER_METADATA_APP_KIND, "c-tail", "meta-c-tail")
        },
    )?;
    let _ = save_history_checkpoint_cas(
        conn,
        &checkpoint(
            CONTAINER_METADATA_APP_KIND,
            "c-tail",
            &cp_bytes,
            &cp_vv,
            "rev-0",
        ),
        None,
    )?;
    append_history_updates(
        conn,
        &[pulled_update(
            CONTAINER_METADATA_APP_KIND,
            "c-tail",
            "remote:meta-tail-1",
            &tail_delta,
            "2026-04-01T00:00:01Z",
        )],
    )?;
    Ok(())
}

#[test]
fn metadata_tail_rows_preserved_by_primary_doc_container_load_and_recovery() -> TestResult {
    let mut dev = EditingDevice::new("editing-meta-tail", 51, &[])?;
    seed_container(&mut dev.conn, "c-tail", "org-1", None, true);
    for (lid, srv_id) in [("doc-1", "srv-1"), ("doc-2", "srv-2")] {
        let mut opts = note_in("c-tail", lid, 610, &format!("Doc {lid}"));
        opts.document_id = Some(srv_id.to_owned());
        let _ = dev.open(&opts)?;
        replace_document_container_links(
            &mut dev.conn,
            srv_id,
            &["c-tail"],
            "2026-04-01T00:00:00Z",
        )?;
    }
    seed_metadata_checkpoint_and_tail(&mut dev.conn)?;

    // 1. The node has the primary document from the settled tail.
    let record = get_container(&mut dev.conn, "c-tail")?.ok_or("missing container")?;
    let node = container_node_from_record(&mut dev.conn, &record)?;
    assert_eq!(node.primary_document_id.as_deref(), Some("srv-1"));
    assert!(node.metadata_ready);
    seed_container(&mut dev.conn, "c-unread", "org-1", None, true);
    let unread = get_container(&mut dev.conn, "c-unread")?.ok_or("missing container")?;
    assert!(!container_node_from_record(&mut dev.conn, &unread)?.metadata_ready);

    // 2. set_container_primary_document with SAME peer_id (801) reconstructs tail,
    // preserves "icon", advances past peer 801's counter, and wins LWW with "srv-2"!
    let updated = set_container_primary_document(
        &mut dev.conn,
        &mut dev.rng,
        "c-tail",
        Some("srv-2"),
        &RecordWriter {
            peer_id: 801,
            peer_salt: None,
            new_row_salt: None,
        },
        None,
        "2026-04-01T00:05:00Z",
    )?;
    assert_eq!(updated.primary_document_id.as_deref(), Some("srv-2"));

    // 3. Move c-tail to dormant_container_metadata (and append one more tail update
    // renaming it to "Recovered Via Tail") and confirm list_recovery_folders reads tail!
    let _ = dev.conn.exec(&SqlQuery {
        sql: r#"DELETE FROM "containers" WHERE id = 'c-tail'"#.to_owned(),
        bindings: Vec::new(),
    })?;
    let _ = dev.conn.exec(&SqlQuery {
        sql:
            r#"INSERT INTO "dormant_container_metadata" (container_id, organization_id, retained_at)
                VALUES ('c-tail', 'org-1', '2026-04-01T00:06:00Z')"#
                .to_owned(),
        bindings: Vec::new(),
    })?;
    let reconstructed = crate::sync::tail_settlement::reconstruct_document_from_storage(
        &mut dev.conn,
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
        &mut dev.conn,
        &[pulled_update(
            CONTAINER_METADATA_APP_KIND,
            "c-tail",
            "remote:meta-tail-2",
            &rename_delta,
            "2026-04-01T00:06:01Z",
        )],
    )?;
    let recovered = list_recovery_folders(&mut dev.conn, Some("org-1"), None)?;
    let rf = recovered.first().ok_or("missing recovery folder")?;
    assert_eq!(rf.name, "Recovered Via Tail");
    assert_eq!(rf.icon.as_deref(), Some("lucide:star"));
    assert_eq!(rf.primary_document_id.as_deref(), Some("srv-2"));
    Ok(())
}

#[test]
fn list_recovery_folders_scopes_by_active_accessible_and_detached_orgs() -> TestResult {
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

#[test]
fn reopen_existing_session_ignores_caller_container_override() -> TestResult {
    let mut dev = EditingDevice::new("editing-reopen-placement", 53, &[])?;
    seed_container(&mut dev.conn, "c-orig", "org-1", None, true);
    seed_container(&mut dev.conn, "c-other", "org-1", None, true);
    let _ = dev.open(&note_in("c-orig", "doc-place", 620, "Stored in c-orig"))?;
    assert!(dev.mgr.close_session("doc-place"));

    let mut reopen_opts = OpenDocumentSessionOptions::new("doc-place", 620, "2026-04-01T00:01:00Z");
    reopen_opts.container_id = Some("c-other".to_owned());
    reopen_opts.create_if_missing = false;
    let reopened = dev.open(&reopen_opts)?;
    assert_eq!(reopened.container_id.as_deref(), Some("c-orig"));

    let edited = dev.save(
        "doc-place",
        &set_text("Updated still in c-orig"),
        "2026-04-01T00:02:00Z",
    )?;
    assert_eq!(edited.container_id.as_deref(), Some("c-orig"));
    let proj =
        tearleads_client::repos::documents::get_document_projection(&mut dev.conn, "doc-place")?
            .ok_or("missing projection")?;
    assert_eq!(proj.container_id.as_deref(), Some("c-orig"));
    Ok(())
}
