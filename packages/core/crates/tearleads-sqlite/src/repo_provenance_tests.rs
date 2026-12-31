//! Schema v39 -> v40 migration and repository tests for
//! `blob_verified_attribution` and `container_verified_attribution` (`#4643` Phase 4b).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::blob_attribution::{
    BlobAttributionEventType, BlobVerifiedAttributionRecord, VerifiedBlobUploader,
    list_blob_verified_attribution_by_blob_ids, list_blob_verified_attribution_for_document,
    record_blob_verified_attribution,
};
use tearleads_client::repos::container_attribution::{
    VerifiedAccessEventAttributionRecord, VerifiedAccessObjectKind,
    list_container_verified_attribution, record_container_verified_attribution,
};
use tearleads_client::repos::document_attribution::TransparencyProofCoords;
use tearleads_client::schema::{
    LOCAL_SCHEMA_LATEST_VERSION, ensure_full_database_schema, migrate_local_schema,
};

use crate::NativeSqliteConnection;

fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_000).unwrap();
    conn
}

#[test]
fn migration_v39_to_v40_creates_blob_and_container_verified_attribution_tables() {
    let mut conn = open_db();
    for sql in [
        r#"DROP TABLE "blob_verified_attribution""#,
        r#"DROP TABLE "container_verified_attribution""#,
        r#"DELETE FROM "local_schema_migrations" WHERE version >= 40"#,
    ] {
        let _ = conn
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }

    assert_eq!(
        migrate_local_schema(&mut conn, 2000).unwrap(),
        LocalSchemaState::Behind {
            version: 39,
            pending_versions: (40..=LOCAL_SCHEMA_LATEST_VERSION).collect(),
        }
    );
    assert_eq!(
        migrate_local_schema(&mut conn, 3000).unwrap(),
        LocalSchemaState::Current {
            version: LOCAL_SCHEMA_LATEST_VERSION,
        }
    );

    let idx_res = conn
        .exec(&SqlQuery {
            sql: r"SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
                      'blob_verified_attribution_document_slot_idx',
                      'blob_verified_attribution_local_slot_idx',
                      'container_verified_attribution_object_epoch_idx'
                    ) ORDER BY name ASC"
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(idx_res.rows.len(), 3);
}

#[test]
fn blob_verified_attribution_roundtrips_backfills_nullable_fields_and_keeps_signer_immutable() {
    let mut db = open_db();
    let bind = BlobVerifiedAttributionRecord {
        blob_id: "blob-1".to_owned(),
        event_hash: "e1".repeat(32),
        document_id: "doc-1".to_owned(),
        local_id: None,
        slot_id: "slot-a".to_owned(),
        binding_id: "bind-1".to_owned(),
        previous_binding_id: None,
        event_type: BlobAttributionEventType::Bind,
        binder_user_id: "alice".to_owned(),
        binder_device_id: "dev-alice".to_owned(),
        binder_key_fingerprint: "fp-alice".to_owned(),
        binder_signed_at: "2026-04-10T10:00:00.000Z".to_owned(),
        uploader: Some(VerifiedBlobUploader {
            user_id: "bob".to_owned(),
            device_id: "dev-bob".to_owned(),
            key_fingerprint: "fp-bob".to_owned(),
            signed_at: "2026-04-10T09:55:00.000Z".to_owned(),
            write_header_hash: Some("wh1".to_owned()),
        }),
        document_manifest_hash: "dm1".to_owned(),
        transparency: TransparencyProofCoords::default(),
    };
    record_blob_verified_attribution(&mut db, std::slice::from_ref(&bind)).unwrap();

    // Conflict with tampered binder_user_id keeps original binder while backfilling
    // previously-null local_id and transparency coords.
    let mut backfill = bind.clone();
    backfill.local_id = Some("local-doc-1".to_owned());
    backfill.binder_user_id = "mallory".to_owned();
    backfill.transparency = TransparencyProofCoords {
        log_id: Some("log-1".to_owned()),
        tree_size: Some(42),
        leaf_index: Some(7),
    };
    let detach = BlobVerifiedAttributionRecord {
        blob_id: "blob-1".to_owned(),
        event_hash: "e2".repeat(32),
        document_id: "doc-1".to_owned(),
        local_id: Some("local-doc-1".to_owned()),
        slot_id: "slot-a".to_owned(),
        binding_id: "bind-1".to_owned(),
        previous_binding_id: None,
        event_type: BlobAttributionEventType::Detach,
        binder_user_id: "carol".to_owned(),
        binder_device_id: "root".to_owned(),
        binder_key_fingerprint: "fp-carol".to_owned(),
        binder_signed_at: "2026-04-10T11:00:00.000Z".to_owned(),
        uploader: None,
        document_manifest_hash: "dm1".to_owned(),
        transparency: TransparencyProofCoords::default(),
    };
    record_blob_verified_attribution(&mut db, &[backfill, detach]).unwrap();

    let by_blob =
        list_blob_verified_attribution_by_blob_ids(&mut db, &["blob-1".to_owned()]).unwrap();
    assert_eq!(by_blob.len(), 2);
    assert_eq!(by_blob[0].event_type, BlobAttributionEventType::Bind);
    assert_eq!(by_blob[0].binder_user_id, "alice");
    assert_eq!(by_blob[0].local_id.as_deref(), Some("local-doc-1"));
    assert_eq!(
        by_blob[0].uploader.as_ref().map(|u| u.user_id.as_str()),
        Some("bob")
    );
    assert_eq!(by_blob[0].transparency.leaf_index, Some(7));
    assert_eq!(by_blob[1].event_type, BlobAttributionEventType::Detach);
    assert_eq!(by_blob[1].binder_user_id, "carol");

    let by_doc =
        list_blob_verified_attribution_for_document(&mut db, None, Some("local-doc-1")).unwrap();
    assert_eq!(by_doc, by_blob);
}

#[test]
fn container_verified_attribution_orders_epochs_then_terminal_events_and_rejects_mismatched_kinds()
{
    let mut db = open_db();
    let delete_ev = VerifiedAccessEventAttributionRecord {
        object_kind: VerifiedAccessObjectKind::Container,
        object_id: "ctr-1".to_owned(),
        event_hash: "c3".repeat(32),
        organization_id: "org-1".to_owned(),
        epoch: 0,
        manifest_hash: None,
        previous_manifest_hash: Some("m2".to_owned()),
        event_id: "ev-3".to_owned(),
        event_type: "container.delete".to_owned(),
        signer_user_id: "alice".to_owned(),
        signer_device_id: "dev-alice".to_owned(),
        signer_key_fingerprint: "fp-alice".to_owned(),
        signed_at: "2026-04-10T12:00:00.000Z".to_owned(),
        detail_json: "{}".to_owned(),
        transparency: TransparencyProofCoords::default(),
    };
    let grant_ev = VerifiedAccessEventAttributionRecord {
        object_kind: VerifiedAccessObjectKind::Container,
        object_id: "ctr-1".to_owned(),
        event_hash: "c2".repeat(32),
        organization_id: "org-1".to_owned(),
        epoch: 2,
        manifest_hash: Some("m2".to_owned()),
        previous_manifest_hash: Some("m1".to_owned()),
        event_id: "ev-2".to_owned(),
        event_type: "container.grant".to_owned(),
        signer_user_id: "alice".to_owned(),
        signer_device_id: "dev-alice".to_owned(),
        signer_key_fingerprint: "fp-alice".to_owned(),
        signed_at: "2026-04-10T10:30:00.000Z".to_owned(),
        detail_json: r#"{"accessLevel":"write","subjectId":"bob","subjectType":"user"}"#.to_owned(),
        transparency: TransparencyProofCoords::default(),
    };
    let create_ev = VerifiedAccessEventAttributionRecord {
        object_kind: VerifiedAccessObjectKind::Container,
        object_id: "ctr-1".to_owned(),
        event_hash: "c1".repeat(32),
        organization_id: "org-1".to_owned(),
        epoch: 1,
        manifest_hash: Some("m1".to_owned()),
        previous_manifest_hash: None,
        event_id: "ev-1".to_owned(),
        event_type: "container.create".to_owned(),
        signer_user_id: "alice".to_owned(),
        signer_device_id: "root".to_owned(),
        signer_key_fingerprint: "fp-root".to_owned(),
        signed_at: "2026-04-10T10:00:00.000Z".to_owned(),
        detail_json: r#"{"parentContainerId":"root-1"}"#.to_owned(),
        transparency: TransparencyProofCoords::default(),
    };
    let bogus_cross_kind = VerifiedAccessEventAttributionRecord {
        object_kind: VerifiedAccessObjectKind::Container,
        object_id: "ctr-1".to_owned(),
        event_hash: "c9".repeat(32),
        organization_id: "org-1".to_owned(),
        epoch: 3,
        manifest_hash: Some("m3".to_owned()),
        previous_manifest_hash: None,
        event_id: "ev-9".to_owned(),
        event_type: "document.link".to_owned(),
        signer_user_id: "mallory".to_owned(),
        signer_device_id: "root".to_owned(),
        signer_key_fingerprint: "fp-m".to_owned(),
        signed_at: "2026-04-10T13:00:00.000Z".to_owned(),
        detail_json: "{}".to_owned(),
        transparency: TransparencyProofCoords::default(),
    };
    record_container_verified_attribution(
        &mut db,
        &[delete_ev, grant_ev, create_ev, bogus_cross_kind],
    )
    .unwrap();

    let rows =
        list_container_verified_attribution(&mut db, VerifiedAccessObjectKind::Container, "ctr-1")
            .unwrap();
    let types: Vec<&str> = rows.iter().map(|r| r.event_type.as_str()).collect();
    assert_eq!(
        types,
        vec!["container.create", "container.grant", "container.delete"]
    );
}
