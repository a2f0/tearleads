//! SQLite migration v37 -> v38 (`author_*` attribution columns +
//! `own_device_labels`), `Authored`/`Relayed` span persistence, and
//! `own_device_labels` repository tests (`#4643` Phase 2b).

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, VerifiedPeerAuthor, list_document_verified_attribution,
    record_document_verified_attribution,
};
use tearleads_client::repos::own_device_labels::{
    OwnDeviceLabelRecord, list_own_device_labels, replace_own_device_labels,
};
use tearleads_client::schema::{
    CANONICAL_LOCAL_SCHEMA_MIGRATIONS, LOCAL_SCHEMA_LATEST_VERSION, ensure_full_database_schema,
    migrate_local_schema, migrate_local_schema_subset,
};

use crate::NativeSqliteConnection;

#[test]
fn migration_v37_to_v38_adds_author_columns_and_own_device_labels_table() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    let up_to_v37 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..36];
    assert_eq!(up_to_v37.last().unwrap().version, 37);
    let _ = migrate_local_schema_subset(&mut conn, up_to_v37, 1000, |_| Ok(())).unwrap();

    // Seed the v37 `document_verified_attribution` table and a pre-v38 Direct row
    // to ensure ALTER TABLE preserves existing rows with ''.
    for stmt in [
        r#"CREATE TABLE "document_verified_attribution" (
             "app_kind" TEXT NOT NULL,
             "local_id" TEXT NOT NULL,
             "peer_id" TEXT NOT NULL,
             "start_counter" INTEGER NOT NULL,
             "end_counter" INTEGER NOT NULL,
             "update_id" TEXT NOT NULL,
             "receive_order" INTEGER NOT NULL,
             "writer_user_id" TEXT NOT NULL,
             "writer_device_id" TEXT NOT NULL,
             "writer_key_fingerprint" TEXT NOT NULL,
             "authority_kind" TEXT NOT NULL,
             "signed_at" TEXT NOT NULL,
             "server_created_at" TEXT NOT NULL,
             "transparency_log_id" TEXT,
             "transparency_tree_size" INTEGER,
             "transparency_leaf_index" INTEGER,
             PRIMARY KEY ("app_kind", "local_id", "peer_id", "start_counter")
           )"#,
        r#"INSERT INTO "document_verified_attribution"
            (app_kind, local_id, peer_id, start_counter, end_counter, update_id, receive_order,
             writer_user_id, writer_device_id, writer_key_fingerprint, authority_kind,
             signed_at, server_created_at)
            VALUES ('documents', 'loc-pre', '10', 0, 5, 'u-pre', 1, 'alice', 'dev-a', 'fp-a', 'direct', 't1', 't2')"#,
    ] {
        let _ = conn
            .exec(&SqlQuery {
                sql: stmt.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }

    assert_eq!(
        migrate_local_schema(&mut conn, 2000).unwrap(),
        LocalSchemaState::Behind {
            version: 37,
            pending_versions: (38..=LOCAL_SCHEMA_LATEST_VERSION).collect(),
        }
    );
    assert_eq!(
        migrate_local_schema(&mut conn, 3000).unwrap(),
        LocalSchemaState::Current {
            version: LOCAL_SCHEMA_LATEST_VERSION,
        }
    );

    let spans = list_document_verified_attribution(&mut conn, "documents", "loc-pre").unwrap();
    assert_eq!(spans.len(), 1);
    assert_eq!(spans[0].authority_kind, AttributionAuthorityKind::Direct);
    assert_eq!(spans[0].writer_user_id, "alice");
    assert_eq!(spans[0].author_user_id, "");

    // Verify new `own_device_labels` table exists and roundtrips cleanly.
    replace_own_device_labels(
        &mut conn,
        "domain-1",
        "alice",
        &[OwnDeviceLabelRecord {
            identity_trust_domain: "domain-1".to_owned(),
            user_id: "alice".to_owned(),
            device_id: "dev-a".to_owned(),
            label: Some("MacBook Pro".to_owned()),
            descriptor_json: Some("{\"os\":\"macOS\",\"platform\":\"desktop\"}".to_owned()),
            updated_at: "2026-04-12T00:00:00Z".to_owned(),
        }],
    )
    .unwrap();
    let labels = list_own_device_labels(&mut conn, "domain-1", "alice").unwrap();
    assert_eq!(labels.len(), 1);
    assert_eq!(
        labels.get("dev-a").unwrap().label.as_deref(),
        Some("MacBook Pro")
    );
}

#[test]
fn attribution_repo_roundtrips_authored_and_relayed_spans_and_updates_own_device_labels() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1000).unwrap();

    let update = IncomingAttributionUpdate {
        update_id: "u-mix".to_owned(),
        writer_user_id: "bob".to_owned(),
        writer_device_id: "device:22222222-2222-4222-8222-222222222222:bb".to_owned(),
        writer_key_fingerprint: "fp-bob".to_owned(),
        authority_kind: AttributionAuthorityKind::Direct,
        signed_at: "2026-04-12T10:00:00Z".to_owned(),
        server_created_at: "2026-04-12T10:00:01Z".to_owned(),
        transparency: TransparencyProofCoords::default(),
        spans: vec![
            IncomingAttributionSpan {
                peer_id: "101".to_owned(),
                start_counter: 0,
                end_counter: 4,
                peer_author: Some(VerifiedPeerAuthor {
                    author_user_id: "alice".to_owned(),
                    author_device_id: "device:11111111-1111-4111-8111-111111111111:aa".to_owned(),
                    author_key_fingerprint: "fp-alice".to_owned(),
                    authority_kind: AttributionAuthorityKind::Relayed,
                }),
            },
            IncomingAttributionSpan {
                peer_id: "202".to_owned(),
                start_counter: 0,
                end_counter: 3,
                peer_author: Some(VerifiedPeerAuthor {
                    author_user_id: "bob".to_owned(),
                    author_device_id: "device:22222222-2222-4222-8222-222222222222:bb".to_owned(),
                    author_key_fingerprint: "fp-bob".to_owned(),
                    authority_kind: AttributionAuthorityKind::Authored,
                }),
            },
        ],
    };
    let written =
        record_document_verified_attribution(&mut db, "documents", "loc-mix", &[update]).unwrap();
    assert_eq!(written, 2);

    let rows = list_document_verified_attribution(&mut db, "documents", "loc-mix").unwrap();
    assert_eq!(rows.len(), 2);
    let relayed = rows.iter().find(|r| r.peer_id == "101").unwrap();
    let authored = rows.iter().find(|r| r.peer_id == "202").unwrap();
    assert_eq!(relayed.authority_kind, AttributionAuthorityKind::Relayed);
    assert_eq!(relayed.writer_user_id, "bob");
    assert_eq!(relayed.author_user_id, "alice");
    assert_eq!(authored.authority_kind, AttributionAuthorityKind::Authored);
    assert_eq!(authored.writer_user_id, "bob");
    assert_eq!(authored.author_user_id, "bob");

    // Replacing own_device_labels from an authoritative chain head clears
    // removed/cleared labels instead of keeping stale cached values.
    replace_own_device_labels(
        &mut db,
        "d1",
        "alice",
        &[OwnDeviceLabelRecord {
            identity_trust_domain: "d1".to_owned(),
            user_id: "alice".to_owned(),
            device_id: "dev-1".to_owned(),
            label: Some("Alice iPhone".to_owned()),
            descriptor_json: Some("{\"platform\":\"ios\"}".to_owned()),
            updated_at: "2026-04-12T10:00:00Z".to_owned(),
        }],
    )
    .unwrap();
    replace_own_device_labels(
        &mut db,
        "d1",
        "alice",
        &[OwnDeviceLabelRecord {
            identity_trust_domain: "d1".to_owned(),
            user_id: "alice".to_owned(),
            device_id: "dev-1".to_owned(),
            label: None,
            descriptor_json: Some("{\"platform\":\"ios\"}".to_owned()),
            updated_at: "2026-04-12T10:01:00Z".to_owned(),
        }],
    )
    .unwrap();
    let labels = list_own_device_labels(&mut db, "d1", "alice").unwrap();
    assert_eq!(labels.len(), 1);
    let d1 = labels.get("dev-1").unwrap();
    assert_eq!(d1.label, None);
    assert_eq!(
        d1.descriptor_json.as_deref(),
        Some("{\"platform\":\"ios\"}")
    );
    replace_own_device_labels(&mut db, "d1", "alice", &[]).unwrap();
    assert!(
        list_own_device_labels(&mut db, "d1", "alice")
            .unwrap()
            .is_empty()
    );
    let _ = SqlValue::Null;
}
