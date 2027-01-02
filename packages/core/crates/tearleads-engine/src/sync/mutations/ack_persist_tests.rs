//! Unit tests for `ack_persist` container signed-place updates.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue};
use tearleads_client::repos::typed_places::{
    keep_typed_places, save_signed_place, waits_for_place,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use super::*;
use crate::sync::document_write::DocumentCreateAck;
use crate::sync::mutations::wire_types::ContainerMutationKekAck;

fn sample_plan(
    cid: &str,
    parent: Option<&str>,
    epoch: u64,
    grants: &Value,
) -> ContainerMutationPlanHead {
    let h = format!("{epoch:064x}");
    ContainerMutationPlanHead {
        container_id: cid.to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: parent.map(str::to_owned),
        metadata_document_id: format!("meta-{cid}"),
        system_slot: None,
        epoch,
        event_hash: h.clone(),
        manifest_hash: h,
        body: json!({ "containerId": cid }),
        event: json!({ "type": "container.revoke" }),
        manifest: json!({ "epoch": epoch }),
        state: json!({ "containerId": cid, "directGrants": grants }),
        key_epoch: None,
        keyring: None,
        previous_keyring: None,
        wraps: Vec::new(),
        effective_access_level: "admin".to_owned(),
    }
}

fn ack_for(plan: &ContainerMutationPlanHead) -> ContainerMutationAck {
    let served = served_bundle_from_plan_head(plan).unwrap();
    let digest = compute_access_manifest_bundle_digest(&served).unwrap();
    ContainerMutationAck {
        head: ContainerHeadAck {
            bundle_digest: digest,
            container_id: plan.container_id.clone(),
            organization_id: plan.organization_id.clone(),
            parent_id: plan.parent_id.clone(),
            system_slot: None,
            manifest_epoch: plan.epoch,
            manifest_hash: plan.manifest_hash.clone(),
            event_hash: plan.event_hash.clone(),
            created_at: "2026-04-08T00:00:00.000Z".to_owned(),
            updated_at: "2026-04-08T00:00:00.000Z".to_owned(),
        },
        container_kek: ContainerMutationKekAck {
            container_key_epoch: 1,
            container_key_epoch_id: "ke-1".to_owned(),
            key_epoch_hash: "a".repeat(64),
            keyring_hash: None,
            key_target_hash: "b".repeat(64),
            parent_container_key_epoch_id: None,
        },
    }
}

#[test]
fn acknowledged_mutations_and_creates_refresh_container_signed_places() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_765_000_000_000).unwrap();
    let now = "2026-04-08T00:00:00.000Z";
    save_signed_place(&mut db, "ctr-1", None, r#"["user:alice","user:bob"]"#).unwrap();

    let revoked = sample_plan(
        "ctr-1",
        None,
        2,
        &json!([{ "subjectType": "user", "subjectId": "alice" }]),
    );
    let ack = ack_for(&revoked);
    persist_acknowledged_container_mutations_atomically(&mut db, &[(&revoked, &ack)], now).unwrap();

    // Insert a doc in ctr-1; Bob was revoked so a spoofed path with Bob must now wait.
    let _ = db
        .exec(&SqlQuery {
            sql: "INSERT INTO documents(app_kind,local_id,document_id,access_epoch,effective_access_level,snapshot_end_version,restored_from_backup,updated_at) VALUES('documents','n1','n1',1,'admin','',0,?1)".to_owned(),
            bindings: vec![SqlValue::Text(now.to_owned())],
        })
        .unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: "INSERT INTO document_container_projection(document_id,container_id,updated_at) VALUES('n1','ctr-1',?1)".to_owned(),
            bindings: vec![SqlValue::Text(now.to_owned())],
        })
        .unwrap();
    keep_typed_places(&mut db, "documents", "n1").unwrap();
    let spoofed = r#"[["ctr-1","ctr-1/shared//",["user:alice","user:bob"]]]"#;
    assert!(
        waits_for_place(&mut db, "documents", "n1", spoofed, "alice").unwrap(),
        "revoked reader Bob must not survive in container_signed_places after ack"
    );

    let created = sample_plan(
        "ctr-new",
        Some("ctr-1"),
        1,
        &json!([{ "subjectType": "user", "subjectId": "carol" }]),
    );
    let meta = json!({
        "event": { "body": { "documentId": "meta-ctr-new" }, "event": {}, "eventHash": "c".repeat(64) },
        "manifest": { "epoch": 1 },
        "manifestHash": "d".repeat(64),
        "state": { "documentId": "meta-ctr-new" },
    });
    let meta_digest =
        compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&meta).unwrap())
            .unwrap();
    let create_ack = ContainerCreateWithMetadataAck {
        container: ack_for(&created),
        metadata_document: DocumentCreateAck {
            id: "meta-ctr-new".to_owned(),
            manifest_hash: "d".repeat(64),
            event_hash: "c".repeat(64),
            bundle_digest: meta_digest,
            target_hash: "e".repeat(64),
            content_key_epoch: 1,
            created_at: now.to_owned(),
            accepted_seed_update_id: None,
            seed_commit_lsn: None,
        },
    };
    persist_acknowledged_container_create_atomically(
        &mut db,
        &created,
        MetadataDocumentBundleWire::from_wire(&meta),
        &create_ack,
        now,
    )
    .unwrap();
    let row = db
        .exec(&SqlQuery {
            sql: "SELECT parent_id, readers FROM container_signed_places WHERE id='ctr-new'"
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(row.rows.len(), 1);
    assert_eq!(
        row.rows[0].columns.get("readers"),
        Some(&SqlValue::Text(r#"["user:carol"]"#.to_owned()))
    );
}
