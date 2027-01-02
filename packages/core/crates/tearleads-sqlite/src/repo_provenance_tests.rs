//! Schema v39 -> v40 migration and repository tests for
//! `blob_verified_attribution` and `container_verified_attribution` (`#4643` Phase 4b).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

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

use crate::test_support::{assert_schema_current, assert_upgrades_from, open_db_at, query};

#[test]
fn migration_v39_to_v40_creates_blob_and_container_verified_attribution_tables() {
    let mut conn = open_db_at(1_000);
    for sql in [
        r#"DROP TABLE "blob_verified_attribution""#,
        r#"DROP TABLE "container_verified_attribution""#,
        r#"DELETE FROM "local_schema_migrations" WHERE version >= 40"#,
    ] {
        let _ = query(&mut conn, sql);
    }

    assert_upgrades_from(&mut conn, 39, 2000);
    assert_schema_current(&mut conn, 3000);

    let idx_res = query(
        &mut conn,
        r"SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
                      'blob_verified_attribution_document_slot_idx',
                      'blob_verified_attribution_local_slot_idx',
                      'container_verified_attribution_object_epoch_idx'
                    ) ORDER BY name ASC",
    );
    assert_eq!(idx_res.rows.len(), 3);
}

#[test]
fn blob_verified_attribution_roundtrips_backfills_nullable_fields_and_keeps_signer_immutable() {
    let mut db = open_db_at(1_000);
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
        event_hash: "e2".repeat(32),
        local_id: Some("local-doc-1".to_owned()),
        event_type: BlobAttributionEventType::Detach,
        binder_user_id: "carol".to_owned(),
        binder_device_id: "root".to_owned(),
        binder_key_fingerprint: "fp-carol".to_owned(),
        binder_signed_at: "2026-04-10T11:00:00.000Z".to_owned(),
        uploader: None,
        ..bind
    };
    let stored = [
        BlobVerifiedAttributionRecord {
            binder_user_id: "alice".to_owned(),
            ..backfill.clone()
        },
        detach.clone(),
    ];
    record_blob_verified_attribution(&mut db, &[backfill, detach]).unwrap();

    let by_blob =
        list_blob_verified_attribution_by_blob_ids(&mut db, &["blob-1".to_owned()]).unwrap();
    assert_eq!(by_blob, stored);

    let by_doc =
        list_blob_verified_attribution_for_document(&mut db, None, Some("local-doc-1")).unwrap();
    assert_eq!(by_doc, by_blob);

    // An uploader is whole, or there is none.
    query(
        &mut db,
        "UPDATE blob_verified_attribution SET uploader_device_id = '' WHERE binder_user_id = 'alice'",
    );
    let rows = list_blob_verified_attribution_by_blob_ids(&mut db, &["blob-1".to_owned()]).unwrap();
    assert_eq!(rows[0].binder_user_id, "alice");
    assert_eq!(rows[0].uploader, None);
}

/// Event `n` on container `ctr-1`, signed by Alice's device, without manifests.
fn access_event(n: u8, epoch: i64, event_type: &str) -> VerifiedAccessEventAttributionRecord {
    VerifiedAccessEventAttributionRecord {
        object_kind: VerifiedAccessObjectKind::Container,
        object_id: "ctr-1".to_owned(),
        event_hash: format!("c{n}").repeat(32),
        organization_id: "org-1".to_owned(),
        epoch,
        manifest_hash: None,
        previous_manifest_hash: None,
        event_id: format!("ev-{n}"),
        event_type: event_type.to_owned(),
        signer_user_id: "alice".to_owned(),
        signer_device_id: "dev-alice".to_owned(),
        signer_key_fingerprint: "fp-alice".to_owned(),
        signed_at: "2026-04-10T10:00:00.000Z".to_owned(),
        detail_json: "{}".to_owned(),
        transparency: TransparencyProofCoords::default(),
    }
}

#[test]
fn container_verified_attribution_orders_epochs_then_terminal_events_and_rejects_mismatched_kinds()
{
    let mut db = open_db_at(1_000);
    let delete_ev = VerifiedAccessEventAttributionRecord {
        previous_manifest_hash: Some("m2".to_owned()),
        signed_at: "2026-04-10T12:00:00.000Z".to_owned(),
        ..access_event(3, 0, "container.delete")
    };
    let grant_ev = VerifiedAccessEventAttributionRecord {
        manifest_hash: Some("m2".to_owned()),
        previous_manifest_hash: Some("m1".to_owned()),
        signed_at: "2026-04-10T10:30:00.000Z".to_owned(),
        detail_json: r#"{"accessLevel":"write","subjectId":"bob","subjectType":"user"}"#.to_owned(),
        transparency: TransparencyProofCoords {
            log_id: Some("log-1".to_owned()),
            tree_size: Some(42),
            leaf_index: Some(7),
        },
        ..access_event(2, 2, "container.grant")
    };
    let create_ev = VerifiedAccessEventAttributionRecord {
        manifest_hash: Some("m1".to_owned()),
        signer_device_id: "root".to_owned(),
        signer_key_fingerprint: "fp-root".to_owned(),
        detail_json: r#"{"parentContainerId":"root-1"}"#.to_owned(),
        ..access_event(1, 1, "container.create")
    };
    let bogus_cross_kind = VerifiedAccessEventAttributionRecord {
        manifest_hash: Some("m3".to_owned()),
        signer_user_id: "mallory".to_owned(),
        signer_device_id: "root".to_owned(),
        signer_key_fingerprint: "fp-m".to_owned(),
        signed_at: "2026-04-10T13:00:00.000Z".to_owned(),
        ..access_event(9, 3, "document.link")
    };
    let stored = [create_ev.clone(), grant_ev.clone(), delete_ev.clone()];
    record_container_verified_attribution(
        &mut db,
        &[delete_ev, grant_ev, create_ev, bogus_cross_kind],
    )
    .unwrap();

    let rows =
        list_container_verified_attribution(&mut db, VerifiedAccessObjectKind::Container, "ctr-1")
            .unwrap();
    assert_eq!(rows, stored);
}
