#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use loro::LoroDoc;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::is_container_binding_superseded;
use tearleads_client::repos::listed_places::compare_listed_place;
use tearleads_client::repos::local_sync_notices::record_folders_left_out;
use tearleads_client::repos::typed_places::save_signed_place;
use tearleads_client::repos::unused_files::queue_orphan_blob_reclaims;
use tearleads_client::sync::purge_ids::{PurgeReplacementDomain, derive_purge_replacement_id};
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use crate::auth::derive_stable_document_id;
use crate::crdt::{encode_version_vector, export_all_updates, export_full_history_snapshot};
use crate::sync::remote_reset::{
    RemoteResetInput, RemoteResetReplacement, clear_remote_sync_state,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

const OLD_ORG: &str = "11111111-1111-4111-8111-111111111111";
const NEW_ORG: &str = "22222222-2222-4222-8222-222222222222";
const OLD_ROOT: &str = "33333333-3333-4333-8333-333333333333";
const OLD_CHILD: &str = "44444444-4444-4444-8444-444444444444";
const NEW_ROOT: &str = "55555555-5555-4555-8555-555555555555";
const NOW_ISO: &str = "2026-04-02T12:00:00.000Z";

fn make_note_snapshot(title: &str, body: &str, att_slot: Option<&str>) -> (String, String) {
    let doc = LoroDoc::new();
    let content = doc.get_map("content");
    content.insert("documentKind", "note").unwrap();
    content.insert("title", title).unwrap();
    let text = doc.get_text("body");
    text.insert(0, body).unwrap();
    if let Some(slot) = att_slot {
        let att_map = content
            .insert_container(&format!("attachment:{slot}"), loro::LoroMap::new())
            .unwrap();
        att_map.insert("slotId", slot).unwrap();
        att_map.insert("name", "photo.png").unwrap();
        att_map.insert("contentSha256", "a".repeat(64)).unwrap();
        att_map.insert("byteLength", 128_i64).unwrap();
    }
    doc.commit();
    let snap = encode_canonical_base64(&export_full_history_snapshot(&doc).unwrap());
    (snap, encode_version_vector(&doc))
}

fn make_meta_updates(name: &str, icon: Option<&str>) -> (String, String) {
    let doc = LoroDoc::new();
    let map = doc.get_map("container");
    map.insert("name", name).unwrap();
    if let Some(ic) = icon {
        map.insert("icon", ic).unwrap();
    }
    doc.commit();
    let upd = encode_canonical_base64(&export_all_updates(&doc).unwrap());
    (upd, encode_version_vector(&doc))
}

fn texts(values: &[&str]) -> Vec<SqlValue> {
    let text = |value: &&str| SqlValue::Text((*value).to_owned());
    values.iter().map(text).collect()
}

fn exec(db: &mut tearleads_sqlite::NativeSqliteConnection, sql: &str, bindings: Vec<SqlValue>) {
    db.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings,
    })
    .unwrap();
}

fn query_val(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    sql: &str,
    bindings: Vec<SqlValue>,
    col: &str,
) -> SqlValue {
    db.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings,
    })
    .unwrap()
    .rows[0]
        .columns
        .get(col)
        .unwrap()
        .clone()
}

fn seed_containers_and_metadata(db: &mut tearleads_sqlite::NativeSqliteConnection) {
    exec(
        db,
        r#"INSERT INTO "containers" ("id", "parent_id", "organization_id", "display_name", "server_created_at", "local_created_at", "local_updated_at")
           VALUES (?1, NULL, ?2, 'Root', ?3, ?3, ?3), (?4, ?1, ?2, 'Projects', ?3, ?3, ?3)"#,
        texts(&[OLD_ROOT, OLD_ORG, NOW_ISO, OLD_CHILD]),
    );
    let (meta_upd, meta_vv) = make_meta_updates("Projects", Some("lucide:folder"));
    exec(
        db,
        r#"INSERT INTO "documents" ("app_kind", "local_id", "document_id", "snapshot_end_version", "updated_at")
           VALUES ('container-metadata', ?1, 'meta-srv-1', ?2, ?3)"#,
        texts(&[OLD_CHILD, &meta_vv, NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "document_history_checkpoints" ("app_kind", "local_id", "snapshot", "end_version_vector", "revision", "updated_at")
           VALUES ('container-metadata', ?1, ?2, ?3, 'rev-meta', ?4)"#,
        texts(&[OLD_CHILD, &meta_upd, &meta_vv, NOW_ISO]),
    );
}

fn seed_documents_and_attachments(db: &mut tearleads_sqlite::NativeSqliteConnection) {
    let (note_snap, note_vv) = make_note_snapshot("My Note", "Hello world", Some("slot-live"));
    exec(
        db,
        r#"INSERT INTO "documents" ("app_kind", "local_id", "document_id", "committed_version", "snapshot_end_version", "updated_at")
           VALUES ('documents', 'doc-local-1', 'doc-srv-1', ?1, ?1, ?2)"#,
        texts(&[&note_vv, NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "document_history_checkpoints" ("app_kind", "local_id", "snapshot", "end_version_vector", "revision", "updated_at")
           VALUES ('documents', 'doc-local-1', ?1, ?2, 'rev-1', ?3)"#,
        texts(&[&note_snap, &note_vv, NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "document_projection" ("local_id", "document_id", "container_id", "organization_id", "document_kind", "title", "updated_at")
           VALUES ('doc-local-1', 'doc-srv-1', ?1, ?2, 'note', 'My Note', ?3)"#,
        texts(&[OLD_CHILD, OLD_ORG, NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "document_attachment_blob_projection" ("local_id", "slot_id", "blob_id", "storage_key", "mime_type", "byte_length", "content_sha256", "updated_at")
           VALUES ('doc-local-1', 'slot-live', 'blob-1', 'sk-live', 'image/png', 128, ?1, ?2)"#,
        texts(&[&"a".repeat(64), NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "document_pending_attachments" ("local_id", "slot_id", "name", "mime_type", "storage_key", "byte_length", "content_sha256", "created_at")
           VALUES ('doc-local-1', 'slot-dropped', 'gone.png', 'image/png', 'sk-dropped', 64, ?1, ?2)"#,
        texts(&[&"b".repeat(64), NOW_ISO]),
    );
}

fn seed_self_contact_and_checkpoints(db: &mut tearleads_sqlite::NativeSqliteConnection) {
    let (sc_snap, sc_vv) = make_note_snapshot("Me", "Contact body", None);
    let sc_local = "self_contact_v1_user-alice";
    exec(
        db,
        r#"INSERT INTO "documents" ("app_kind", "local_id", "document_id", "snapshot_end_version", "updated_at")
           VALUES ('documents', ?1, NULL, ?2, ?3)"#,
        texts(&[sc_local, &sc_vv, NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "document_history_checkpoints" ("app_kind", "local_id", "snapshot", "end_version_vector", "revision", "updated_at")
           VALUES ('documents', ?1, ?2, ?3, 'rev-sc', ?4)"#,
        texts(&[sc_local, &sc_snap, &sc_vv, NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "document_projection" ("local_id", "document_id", "container_id", "organization_id", "document_kind", "title", "updated_at")
           VALUES (?1, NULL, ?2, ?3, 'contact', 'Me', ?4)"#,
        texts(&[sc_local, OLD_CHILD, OLD_ORG, NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "principal_policy_checkpoints" ("principal_type", "principal_id", "organization_id", "version", "state_hash", "updated_at")
           VALUES ('organization', ?1, ?1, 1, ?2, ?3)"#,
        texts(&[OLD_ORG, &"c".repeat(64), NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "transparency_log_pins" ("log_id", "latest_seen_checkpoint_json", "latest_witnessed_checkpoint_json", "unwitnessed_checkpoints_json", "updated_at")
           VALUES ('transparency.tearleads.com/v1/prod', '{}', NULL, '[]', ?1)"#,
        texts(&[NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "principal_policy_bundles" ("principal_type", "principal_id", "state_hash", "is_current", "current_state_json", "current_payload_json", "current_projection_json", "current_grants_json", "current_member_envelopes_json", "previous_states_json", "updated_at")
           VALUES ('organization', ?1, ?2, 1, '{}', '{}', '[]', '[]', '{}', '[]', ?3)"#,
        texts(&[OLD_ORG, &"c".repeat(64), NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "container_sync_watermarks" ("lane_kind", "lane_id", "updated_at")
           VALUES ('container_parent', 'root', ?1), ('container_documents', ?2, ?1)"#,
        texts(&[NOW_ISO, OLD_CHILD]),
    );
}

fn seed_org_data(db: &mut tearleads_sqlite::NativeSqliteConnection) {
    seed_containers_and_metadata(db);
    seed_documents_and_attachments(db);
    seed_self_contact_and_checkpoints(db);
}

fn seed_pre_hydrated_replacement(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    secret: &[u8; 32],
) {
    let rep_child = derive_purge_replacement_id(
        PurgeReplacementDomain::Container,
        NEW_ORG,
        OLD_CHILD,
        secret,
    )
    .unwrap();
    let rep_doc = derive_purge_replacement_id(
        PurgeReplacementDomain::Document,
        NEW_ORG,
        "doc-srv-1",
        secret,
    )
    .unwrap();
    exec(
        db,
        r#"INSERT INTO "containers" ("id", "parent_id", "organization_id", "display_name", "local_created_at", "local_updated_at")
           VALUES (?1, ?2, ?3, 'Hydrated Projects', ?4, ?4)"#,
        texts(&[&rep_child, NEW_ROOT, NEW_ORG, NOW_ISO]),
    );
    let (hyd_snap, hyd_vv) = make_note_snapshot("Hydrated Note", "From device 1", None);
    exec(
        db,
        r#"INSERT INTO "documents" ("app_kind", "local_id", "document_id", "snapshot_end_version", "updated_at")
           VALUES ('documents', 'hyd-local-1', ?1, ?2, ?3)"#,
        texts(&[&rep_doc, &hyd_vv, NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "document_history_checkpoints" ("app_kind", "local_id", "snapshot", "end_version_vector", "revision", "updated_at")
           VALUES ('documents', 'hyd-local-1', ?1, ?2, 'rev-hyd', ?3)"#,
        texts(&[&hyd_snap, &hyd_vv, NOW_ISO]),
    );
    exec(
        db,
        r#"INSERT INTO "document_projection" ("local_id", "document_id", "container_id", "organization_id", "document_kind", "title", "updated_at")
           VALUES ('hyd-local-1', ?1, ?2, ?3, 'note', 'Hydrated Note', ?4)"#,
        texts(&[&rep_doc, &rep_child, NEW_ORG, NOW_ISO]),
    );
}

#[test]
fn clear_remote_sync_state_replacement_derives_ids_remaps_self_contact_and_preserves_checkpoints() {
    let dir = TempTestDir::new("remote-reset-replace");
    let mut db = open_chacha_db(&dir, "reset.db", 0x11);
    seed_org_data(&mut db);
    for (folder, org) in [("gone", OLD_ORG), ("gone-elsewhere", NEW_ORG)] {
        record_folders_left_out(&mut db, org, &[folder], NOW_ISO).unwrap();
    }
    queue_orphan_blob_reclaims(&mut db, &["sk-live".to_owned()]).unwrap();
    for removed in [OLD_CHILD, "ctr-elsewhere"] {
        for insert in [
            r#"INSERT INTO "container_hydration_tombstones" (container_id, reason, updated_at)
               VALUES (?1, 'access_revoked', 'then')"#,
            r#"INSERT INTO "container_restorations" (container_id, generation, listed_row, listed_at)
               VALUES (?1, 1, '{}', 'then')"#,
        ] {
            exec(&mut db, insert, vec![SqlValue::Text(removed.to_owned())]);
        }
    }
    let lost_folder = r#"INSERT INTO "container_sync_watermarks" (lane_kind, lane_id, watermark_id) VALUES ('container_organization', 'gone', ?1)"#;
    let old_org = vec![SqlValue::Text(OLD_ORG.to_owned())];
    exec(&mut db, lost_folder, old_org);
    for folder in [OLD_CHILD, "gone", "ctr-elsewhere"] {
        save_signed_place(&mut db, folder, None, "[]").unwrap();
        let _ = compare_listed_place(&mut db, folder, Some("listed")).unwrap();
    }
    let mut rng = TestRng(81);
    let secret = Zeroizing::new([0x55_u8; 32]);

    let res = clear_remote_sync_state(
        &mut db,
        &mut rng,
        &RemoteResetInput {
            organization_id: OLD_ORG.to_owned(),
            replacement: Some(RemoteResetReplacement {
                organization_id: NEW_ORG.to_owned(),
                root_container_id: NEW_ROOT.to_owned(),
                id_derivation_secret: secret.clone(),
            }),
        },
        NOW_ISO,
    )
    .unwrap();

    assert_eq!(res.reset_container_count, 2);
    assert_eq!(res.reset_document_count, 3);
    assert_eq!(res.cleared_principal_policy_count, 1);
    assert_eq!(res.cleared_sync_cursor_count, 2);
    assert_eq!(res.queued_container_create_count, 2);
    assert_eq!(res.queued_document_update_count, 3);
    assert_eq!(res.queued_attachment_upload_count, 1);
    for (table, id) in [
        ("container_hydration_tombstones", "container_id"),
        ("container_restorations", "container_id"),
        ("container_signed_places", "id"),
        ("container_listed_places", "id"),
    ] {
        let left = format!(r#"SELECT group_concat("{id}") AS ids FROM "{table}""#);
        let left = query_val(&mut db, &left, Vec::new(), "ids");
        assert_eq!(left, SqlValue::Text("ctr-elsewhere".to_owned()), "{table}");
    }

    for (sql, col, expected) in [
        (
            r#"SELECT COUNT(*) AS v FROM "principal_policy_checkpoints""#,
            "v",
            SqlValue::Integer(1),
        ),
        (
            r#"SELECT COUNT(*) AS v FROM "transparency_log_pins""#,
            "v",
            SqlValue::Integer(1),
        ),
        (
            r#"SELECT COUNT(*) AS v FROM "principal_policy_bundles""#,
            "v",
            SqlValue::Integer(0),
        ),
        (
            r#"SELECT group_concat("container_id") AS v FROM "folders_left_out""#,
            "v",
            SqlValue::Text("gone-elsewhere".to_owned()),
        ),
        (
            // Neither the file of the upload that ends here nor that of the one that is
            // queued again. The latter was queued for deletion before.
            r#"SELECT group_concat("storage_key") AS v FROM "document_orphan_blob_reclaims""#,
            "v",
            SqlValue::Null,
        ),
        (
            r#"SELECT "slot_id" AS v FROM "document_pending_attachments""#,
            "v",
            SqlValue::Text("slot-live".to_owned()),
        ),
    ] {
        assert_eq!(query_val(&mut db, sql, Vec::new(), col), expected, "{sql}");
    }
    assert_derived_containers_and_self_contact(&mut db, &secret);
}

fn assert_derived_containers_and_self_contact(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    secret: &[u8; 32],
) {
    for left in [OLD_ROOT, OLD_CHILD, "never-held"] {
        assert!(is_container_binding_superseded(db, left, OLD_ORG).unwrap());
    }
    let new_old_root =
        derive_purge_replacement_id(PurgeReplacementDomain::Container, NEW_ORG, OLD_ROOT, secret)
            .unwrap();
    let new_old_child = derive_purge_replacement_id(
        PurgeReplacementDomain::Container,
        NEW_ORG,
        OLD_CHILD,
        secret,
    )
    .unwrap();
    assert_eq!(
        query_val(
            db,
            r#"SELECT "parent_id" FROM "containers" WHERE "id" = ?1"#,
            vec![SqlValue::Text(new_old_root.clone())],
            "parent_id"
        ),
        SqlValue::Text(NEW_ROOT.to_owned())
    );
    assert_eq!(
        query_val(
            db,
            r#"SELECT "parent_id" FROM "containers" WHERE "id" = ?1"#,
            vec![SqlValue::Text(new_old_child.clone())],
            "parent_id"
        ),
        SqlValue::Text(new_old_root)
    );
    for (kind, lid) in [
        ("documents", "doc-local-1"),
        ("container-metadata", new_old_child.as_str()),
    ] {
        let salt_sql =
            r#"SELECT "peer_salt" FROM "documents" WHERE "app_kind" = ?1 AND "local_id" = ?2"#;
        assert!(matches!(
            query_val(db, salt_sql, texts(&[kind, lid]), "peer_salt"),
            SqlValue::Text(ref s) if !s.is_empty()
        ));
        let rec_sql = r#"SELECT COUNT(*) AS cnt FROM "document_history_updates" WHERE "app_kind" = ?1 AND "local_id" = ?2 AND "origin" = 'outbox' AND "id" LIKE 'recovery:%'"#;
        assert_eq!(
            query_val(db, rec_sql, texts(&[kind, lid]), "cnt"),
            SqlValue::Integer(1)
        );
    }
    let sc_prev = derive_stable_document_id("self_contact_v1_user-alice");
    let sc_derived =
        derive_purge_replacement_id(PurgeReplacementDomain::Document, NEW_ORG, &sc_prev, secret)
            .unwrap();
    assert_eq!(
        query_val(
            db,
            r#"SELECT "recovery_document_id" FROM "documents" WHERE "app_kind" = 'documents' AND "local_id" = ?1"#,
            vec![SqlValue::Text(sc_derived.clone())],
            "recovery_document_id"
        ),
        SqlValue::Text(sc_derived)
    );
}

/// A backup can hold the row of a removed attachment without its file, and a note that has it.
#[test]
fn a_reset_uploads_nothing_for_a_row_without_a_file() {
    let dir = TempTestDir::new("remote-reset-no-file");
    let mut db = open_chacha_db(&dir, "no-file.db", 0x33);
    seed_org_data(&mut db);
    let without_file = r#"UPDATE "document_attachment_blob_projection" SET storage_key = '', detached_at = 'then'"#;
    exec(&mut db, without_file, Vec::new());
    let input = RemoteResetInput {
        organization_id: OLD_ORG.to_owned(),
        replacement: None,
    };
    let reset = clear_remote_sync_state(&mut db, &mut TestRng(84), &input, NOW_ISO).unwrap();
    assert_eq!(reset.reset_document_count, 3);
    assert_eq!(reset.queued_attachment_upload_count, 0);
    let waiting = r#"SELECT COUNT(*) AS v FROM "document_pending_attachments""#;
    let waiting = query_val(&mut db, waiting, Vec::new(), "v");
    assert_eq!(waiting, SqlValue::Integer(0));
}

#[test]
fn clear_remote_sync_state_folds_pre_hydrated_replacement_rows_without_duplicates() {
    let dir = TempTestDir::new("remote-reset-fold");
    let mut db = open_chacha_db(&dir, "fold.db", 0x22);
    seed_org_data(&mut db);
    let mut rng = TestRng(82);
    let secret = Zeroizing::new([0x55_u8; 32]);
    seed_pre_hydrated_replacement(&mut db, &secret);

    let res = clear_remote_sync_state(
        &mut db,
        &mut rng,
        &RemoteResetInput {
            organization_id: OLD_ORG.to_owned(),
            replacement: Some(RemoteResetReplacement {
                organization_id: NEW_ORG.to_owned(),
                root_container_id: NEW_ROOT.to_owned(),
                id_derivation_secret: secret,
            }),
        },
        NOW_ISO,
    )
    .unwrap();

    assert_eq!(res.queued_container_create_count, 1);
    assert_eq!(
        query_val(
            &mut db,
            r#"SELECT COUNT(*) AS cnt FROM "documents" WHERE "local_id" = 'doc-local-1'"#,
            Vec::new(),
            "cnt"
        ),
        SqlValue::Integer(0)
    );
    assert_eq!(
        query_val(
            &mut db,
            r#"SELECT COUNT(*) AS cnt FROM "document_history_updates" WHERE "local_id" = 'hyd-local-1' AND "origin" = 'outbox' AND "id" LIKE 'recovery:%'"#,
            Vec::new(),
            "cnt"
        ),
        SqlValue::Integer(1)
    );
    assert!(matches!(
        query_val(
            &mut db,
            r#"SELECT "peer_salt" FROM "documents" WHERE "app_kind" = 'documents' AND "local_id" = 'hyd-local-1'"#,
            Vec::new(),
            "peer_salt"
        ),
        SqlValue::Text(ref salt) if !salt.is_empty()
    ));
    assert_eq!(
        query_val(
            &mut db,
            r#"SELECT "local_id" FROM "document_pending_attachments" WHERE "slot_id" = 'slot-live'"#,
            Vec::new(),
            "local_id"
        ),
        SqlValue::Text("hyd-local-1".to_owned())
    );
}
