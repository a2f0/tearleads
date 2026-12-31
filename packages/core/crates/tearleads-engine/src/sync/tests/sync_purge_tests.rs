#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_document_purge_checkpoint,
};
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, list_document_container_links,
    list_document_projections_in_container, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_core::pqc::ml_dsa87_keygen;

use super::sync_projections_verify_tests as proj_fx;
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::create_document_with_peer_id;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::SyncError;
use crate::sync::device_chain::EpochSecretMap;
use crate::sync::document_pull::{ApplyPulledPageInput, judge_and_apply_pulled_document_page};
use crate::sync::document_sync_wire::{
    DocumentSyncPullPageWire, DocumentSyncResponseWire, WriterKeyMap,
};
use crate::sync::ids::{DocumentId, OrganizationId};
use crate::sync::projections_logs::RecoveredDocumentDeks;
use crate::sync::purge::{
    DocumentPurgeCommitContext, VerifiedContainerPath, fetch_document_purge_proof,
    submit_document_purge, verify_and_commit_document_purge_proof,
};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

struct PurgeFixture {
    admin_pub: Vec<u8>,
    writer_pub: Vec<u8>,
    auth_path: VerifiedContainerPath,
    writer_proof: Value,
    admin_proof: Value,
    admin_ev_hash: String,
}

/// This device has verified `bundle` as the head of its document or folder.
pub(crate) fn pin_head(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    object_kind: &str,
    bundle: &Value,
) {
    let state = &bundle["state"];
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let pin = AccessManifestCheckpoint {
        object_kind: object_kind.to_owned(),
        organization_id: text(&state["organizationId"]),
        object_id: text(&state[format!("{object_kind}Id")]),
        epoch: state["epoch"].as_i64().unwrap(),
        manifest_hash: text(&bundle["manifestHash"]),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(db, &pin).unwrap();
}

/// A note in a folder that this device has synced and not changed since.
pub(crate) fn seed_local_note(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    local_id: &str,
    document_id: &str,
    (organization_id, container_id): (&str, &str),
) {
    let _ = upsert_document(
        db,
        &DocumentRecord {
            app_kind: "notes".to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(document_id.to_owned()),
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
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    let note = create_document_with_peer_id(800).unwrap();
    initialize_document_kind(&note, "note").unwrap();
    set_document_text(&note, "To be purged").unwrap();
    materialize_document_projections(
        db,
        &note,
        &DocumentMaterializationInput {
            local_id,
            document_id: Some(document_id),
            container_id: Some(container_id),
            organization_id: Some(organization_id),
            icon: None,
            updated_at: "2026-04-01T00:00:00Z",
        },
    )
    .unwrap();
    replace_document_container_links(db, document_id, &[container_id], "2026-04-01T00:00:00Z")
        .unwrap();
}

fn build_purge_fixture(db: &mut tearleads_sqlite::NativeSqliteConnection) -> PurgeFixture {
    seed_local_note(db, "loc-p", "doc-p", ("org-p", "ctr-p"));
    let (admin_pub, admin_priv) = ml_dsa87_keygen(&[0x71_u8; 32]).unwrap();
    let (writer_pub, writer_priv) = ml_dsa87_keygen(&[0x72_u8; 32]).unwrap();

    let ctr_bundle = proj_fx::build_signed_root_container_bundle(
        "ctr-p",
        "org-p",
        &json!([
            { "subjectType": "user", "subjectId": "admin-1", "accessLevel": "admin" },
            { "subjectType": "user", "subjectId": "writer-1", "accessLevel": "write" },
        ]),
        "admin-1",
        &admin_pub,
        &admin_priv,
    );
    let ctr_hash = ctr_bundle["manifestHash"].as_str().unwrap();
    let admin_signer = proj_fx::FixtureSigner::new("admin-1", &admin_pub, &admin_priv);
    let doc_bundle =
        proj_fx::build_signed_doc_link_bundle("doc-p", "org-p", "ctr-p", ctr_hash, admin_signer);
    let doc_hash = doc_bundle["manifestHash"].as_str().unwrap();
    pin_head(db, "container", &ctr_bundle);
    pin_head(db, "document", &doc_bundle);
    let auth_path = VerifiedContainerPath::verify_against_checkpoints(
        db,
        OrganizationId::new("org-p"),
        &json!([{ "manifestHash": ctr_hash, "state": ctr_bundle["state"] }]),
    )
    .unwrap();
    let purge_body = json!({
        "eventType": "document.purge",
        "containerId": "ctr-p",
        "containerManifestHash": ctr_hash,
        "documentManifestHash": doc_hash,
        "authorizingContainerManifestHashes": [ctr_hash],
    });
    let purge_target = proj_fx::AccessEventTarget {
        object_kind: "document",
        object_id: "doc-p",
        organization_id: "org-p",
        event_type: "document.purge",
    };
    let (writer_ev, _) = proj_fx::sign_access_event_fixture(
        purge_target,
        Some(doc_hash),
        &[ctr_hash],
        &purge_body,
        proj_fx::FixtureSigner::new("writer-1", &writer_pub, &writer_priv),
    );
    let (admin_ev, admin_ev_hash) = proj_fx::sign_access_event_fixture(
        purge_target,
        Some(doc_hash),
        &[ctr_hash],
        &purge_body,
        admin_signer,
    );
    PurgeFixture {
        admin_pub,
        writer_pub,
        auth_path,
        writer_proof: json!({
            "documentId": "doc-p",
            "purgeEvent": { "event": writer_ev, "body": purge_body },
            "documentManifest": { "manifestHash": doc_hash, "state": doc_bundle["state"] },
            "reclaimedBlobStorageKeys": ["blob/1"],
        }),
        admin_proof: json!({
            "documentId": "doc-p",
            "purgeEvent": { "event": admin_ev, "body": purge_body },
            "documentManifest": { "manifestHash": doc_hash, "state": doc_bundle["state"] },
            "reclaimedBlobStorageKeys": ["blob/1"],
        }),
        admin_ev_hash,
    }
}

fn purge_ctx<'a>(
    signer_public_key: &'a [u8],
    authorizing_path: &'a VerifiedContainerPath,
    recreation_secret: Option<&'a [u8]>,
    now_iso: &'a str,
) -> DocumentPurgeCommitContext<'a> {
    DocumentPurgeCommitContext {
        document_id: DocumentId::new("doc-p"),
        organization_id: OrganizationId::new("org-p"),
        signer_public_key,
        authorizing_path,
        principal_policies: None,
        recreation_secret,
        app_kind: "notes",
        now_iso,
    }
}

fn assert_invalid_purges_rejected(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    fx: &PurgeFixture,
) {
    // 1. Security negative: write-only signer MUST be refused with ZERO local teardown,
    // even when a pinned path carries injected `level: "admin"` / forged `principals`.
    let mut forged_entry = fx.auth_path.as_slice()[0].clone();
    let forged_obj = forged_entry.as_object_mut().unwrap();
    let _ = forged_obj.insert("level".to_owned(), json!("admin"));
    let _ = forged_obj.insert(
        "principals".to_owned(),
        json!([["group", "grp-forged", true]]),
    );
    let forged_path = VerifiedContainerPath::verify_against_checkpoints(
        db,
        OrganizationId::new("org-p"),
        &Value::Array(vec![forged_entry]),
    )
    .unwrap();
    for path in [&fx.auth_path, &forged_path] {
        assert!(
            verify_and_commit_document_purge_proof(
                db,
                &fx.writer_proof,
                &purge_ctx(&fx.writer_pub, path, None, "2026-04-01T00:00:01Z"),
            )
            .is_err()
        );
    }
    assert!(
        get_document_purge_checkpoint(db, "doc-p")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        list_document_projections_in_container(db, "ctr-p")
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        list_document_container_links(db, "doc-p").unwrap(),
        vec!["ctr-p"]
    );

    // 2. Security negative: wrong ML-DSA-87 public key MUST fail signature verification!
    assert!(
        verify_and_commit_document_purge_proof(
            db,
            &fx.admin_proof,
            &purge_ctx(&fx.writer_pub, &fx.auth_path, None, "2026-04-01T00:00:02Z"),
        )
        .is_err()
    );

    // 2b. Tampered documentManifest.state (disagrees with manifestHash) MUST be refused!
    let mut bad_manifest_state_proof = fx.admin_proof.clone();
    bad_manifest_state_proof["documentManifest"]["state"]["epoch"] = json!(999);
    assert!(
        verify_and_commit_document_purge_proof(
            db,
            &bad_manifest_state_proof,
            &purge_ctx(&fx.admin_pub, &fx.auth_path, None, "2026-04-01T00:00:02Z"),
        )
        .is_err()
    );
}

#[test]
fn verified_document_purge_proof_pins_terminal_anchor_deletes_projections_and_blocks_pulls() {
    let dir = TempTestDir::new("doc-purge-proof");
    let mut db = open_chacha_db(&dir, "purge.db", 0x56);
    let fx = build_purge_fixture(&mut db);
    assert_invalid_purges_rejected(&mut db, &fx);

    // 3. Valid admin purge proof commits terminal pin, marks RemotelyPurged, deletes projection!
    let committed = verify_and_commit_document_purge_proof(
        &mut db,
        &fx.admin_proof,
        &purge_ctx(
            &fx.admin_pub,
            &fx.auth_path,
            Some(&[0xaa_u8; 32]),
            "2026-04-01T00:00:03Z",
        ),
    )
    .unwrap();
    assert_eq!(
        committed.purge_checkpoint.purge_event_hash,
        fx.admin_ev_hash
    );
    assert_eq!(committed.reclaimed_blob_storage_keys, vec!["blob/1"]);
    assert!(committed.recreation_document_id.is_some());
    assert_eq!(
        list_document_projections_in_container(&mut db, "ctr-p")
            .unwrap()
            .len(),
        0
    );
    assert!(
        list_document_container_links(&mut db, "doc-p")
            .unwrap()
            .is_empty(),
        "valid admin purge commit must tear down document_container_projection links"
    );
    assert!(matches!(
        get_document(&mut db, "notes", "loc-p")
            .unwrap()
            .unwrap()
            .sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ));

    assert_purged_doc_refuses_pull(&mut db);
}

fn assert_purged_doc_refuses_pull(db: &mut tearleads_sqlite::NativeSqliteConnection) {
    let crypto = PureRustBulkCrypto;
    let empty_pull = DocumentSyncResponseWire {
        document_id: "doc-p".to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        accepted_outgoing_update_created_at: None,
        commit_lsn: Some("0/1".to_owned()),
        commit_lsn_tracked: true,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire::default(),
        updates: Vec::new(),
    };
    let empty_deks = RecoveredDocumentDeks {
        by_epoch: EpochSecretMap::new(),
    };
    let empty_writers = WriterKeyMap::new();
    let empty_auths = StringMap::new();
    let pull_err = judge_and_apply_pulled_document_page(
        db,
        &crypto,
        &empty_pull,
        &ApplyPulledPageInput {
            app_kind: "notes",
            local_id: "loc-p",
            organization_id: "org-p",
            own_peer_id: 800,
            deks: &empty_deks,
            writer_public_keys: &empty_writers,
            document_authorizations: &empty_auths,
            is_first_page: true,
            sent_processed_cursor: None,
            rebuild_budget_bytes: None,
            new_row_salt: None,
            projection_metadata: None,
            now_iso: "2026-04-01T00:00:04Z",
        },
    )
    .unwrap_err();
    assert!(matches!(pull_err, SyncError::Protocol(_)));
}

#[test]
fn fetch_and_submit_document_purge_http_helpers_validate_paths_and_round_trip() {
    let dir = TempTestDir::new("sync-purge-http");
    let mut db = open_chacha_db(&dir, "purge-http.db", 0x6b);
    let clock = FixedClock(1_765_000_000_000);
    let fix = build_purge_fixture(&mut db);
    let cp_hash = "a".repeat(64);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &fix.admin_proof),
        json_resp(200, &fix.admin_proof),
    ]);
    let mut client = authed_client(&mut http, &clock);

    // Invalid path segment / non-hex checkpoint hash MUST fail before HTTP.
    assert!(matches!(
        fetch_document_purge_proof(&mut db, &mut client, "../evil", None),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        fetch_document_purge_proof(&mut db, &mut client, "doc-p", Some("not-hex")),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        submit_document_purge(&mut db, &mut client, "doc/p", &json!({})),
        Err(SyncError::Protocol(_))
    ));

    let fetched =
        fetch_document_purge_proof(&mut db, &mut client, "doc-p", Some(&cp_hash)).unwrap();
    assert_eq!(fetched["documentId"], "doc-p");
    let submitted =
        submit_document_purge(&mut db, &mut client, "doc-p", &json!({ "purge": true })).unwrap();
    let committed = verify_and_commit_document_purge_proof(
        &mut db,
        &submitted,
        &purge_ctx(&fix.admin_pub, &fix.auth_path, None, "2026-04-01T00:00:05Z"),
    )
    .unwrap();
    assert_eq!(
        committed.purge_checkpoint.purge_event_hash,
        fix.admin_ev_hash
    );
    assert_eq!(
        list_document_projections_in_container(&mut db, "ctr-p")
            .unwrap()
            .len(),
        0,
        "purge commit must tear down local projections"
    );
    assert!(matches!(
        get_document(&mut db, "notes", "loc-p")
            .unwrap()
            .unwrap()
            .sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ));
    assert_eq!(http.seen.len(), 2);
    assert!(http.seen[0].url.ends_with(&format!(
        "/documents/doc-p/purge?documentCheckpointManifestHash={cp_hash}"
    )));
    assert!(http.seen[1].url.ends_with("/documents/doc-p/purge"));
}

#[test]
fn unverified_authorizing_path_in_purge_proof_cannot_mutate_local_containers() {
    let dir = TempTestDir::new("sync-purge-injected-path");
    let mut db = open_chacha_db(&dir, "purge-injected.db", 0x6c);
    let fx = build_purge_fixture(&mut db);
    upsert_container(
        &mut db,
        &ContainerRecord {
            id: "ctr-victim".to_owned(),
            organization_id: "org-victim-listed".to_owned(),
            parent_id: Some("orig-parent".to_owned()),
            system_slot: None,
            metadata_document_id: Some("orig-meta".to_owned()),
            display_name: Some("Victim".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: true,
            server_created_at: Some("2026-04-01T00:00:05Z".to_owned()),
            server_updated_at: Some("2026-04-01T00:00:05Z".to_owned()),
            local_created_at: "2026-04-01T00:00:05Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:05Z".to_owned(),
        },
    )
    .unwrap();
    let _ = advance_access_manifest_checkpoint(
        &mut db,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: "org-victim-real".to_owned(),
            object_id: "ctr-victim".to_owned(),
            epoch: 1,
            manifest_hash: "1".repeat(64),
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    let mut injected = fx.admin_proof.clone();
    injected["authorizingContainerPath"] = json!([{
        "manifestHash": "e".repeat(64),
        "state": {
            "containerId": "ctr-victim", "organizationId": "org-victim-real",
            "parentContainerId": "attacker-parent", "metadataDocumentId": "attacker-meta",
            "systemSlot": Value::Null,
        }
    }]);
    let _ = verify_and_commit_document_purge_proof(
        &mut db,
        &injected,
        &purge_ctx(&fx.admin_pub, &fx.auth_path, None, "2026-04-01T00:00:10Z"),
    )
    .expect("verified authorizing path must commit despite injected proof path");
    let victim = get_container(&mut db, "ctr-victim").unwrap().unwrap();
    assert_eq!(victim.organization_id, "org-victim-listed");
    assert_eq!(victim.parent_id.as_deref(), Some("orig-parent"));
    assert_eq!(victim.metadata_document_id.as_deref(), Some("orig-meta"));
    assert_eq!(list_security_incidents(&mut db, 20).unwrap().len(), 0);
}
