//! Durable recovery tests for refuted folder roles across restarts.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentSyncFailure, REFUTED_FOLDER_ROLE_REFUSAL_CODE,
    get_document_projection, set_document_sync_failure, upsert_document_projection,
};
use tearleads_client::repos::refuted_container_roles::save_refuted_container_role;
use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_engine::sync::coordinator::SyncLaneKind;

use crate::containers::tests_listed_roles::{FOLDER_ID, NOW, SLOT};
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::call_ok;
use crate::sync::tests_owed_reads::seed_read_name;
use crate::test_host::NativeCallbackHost;

fn seed_held_doc(host: &NativeCallbackHost) {
    let mut storage = HostStoragePort::new(host);
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "documents"
                      (app_kind, local_id, snapshot_end_version, effective_access_level, updated_at)
                    VALUES ('documents', 'held-doc', '', 'admin', '2026-12-19T00:00:00.000Z')"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    upsert_document_projection(
        &mut storage,
        &DocumentProjectionRecord {
            local_id: "held-doc".to_owned(),
            document_id: None,
            container_id: Some(FOLDER_ID.to_owned()),
            organization_id: Some(ORG_ID.to_owned()),
            document_kind: "note".to_owned(),
            icon: None,
            title: "Held".to_owned(),
            updated_at: NOW.to_owned(),
        },
        "",
        None,
    )
    .unwrap();
    let _ = set_document_sync_failure(
        &mut storage,
        DOCUMENTS_APP_KIND,
        "held-doc",
        &DocumentSyncFailure::Failed {
            code: Some(REFUTED_FOLDER_ROLE_REFUSAL_CODE.to_owned()),
            message: "refuted".to_owned(),
            attempted_at: NOW.to_owned(),
        },
        NOW,
    )
    .unwrap();
}

/// Restarting after a stored role was refuted must re-enqueue the cleared parent
/// crawl during durable discovery recovery and release held documents if a
/// confirmed system folder is already present on startup.
#[test]
fn refuted_role_parent_crawl_and_held_doc_release_recover_on_restart() {
    let (host, mut state, actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(
        &host,
        &mut state,
        FOLDER_ID,
        Some(ROOT_ID),
        "FalseRole",
        None,
    );
    let mut storage = HostStoragePort::new(&host);
    save_refuted_container_role(&mut storage, FOLDER_ID, SLOT).unwrap();

    // (a) Cleared parent watermark must be enqueued by durable discovery recovery.
    let parent_lane = SyncLaneKind::ContainerParent {
        parent_id: Some(ROOT_ID.to_owned()),
    };
    let sync = state.sync.as_mut().unwrap();
    sync.enqueue_durable_discovery_syncs(&mut storage);
    let queued = format!("{:?}", sync.engine.scheduler());
    assert!(
        queued.contains(&parent_lane.key()),
        "durable discovery must re-crawl cleared parent for refuted role: {queued}"
    );

    // (b) If a confirmed real system folder is already present on restart,
    // startup session activation releases held unsent documents without waiting
    // for an unrelated lane to finish.
    upsert_synced_ctr(
        &host,
        &mut state,
        "real-folder",
        Some(ROOT_ID),
        "Real",
        Some(SLOT),
    );
    let mut real = get_container(&mut storage, "real-folder").unwrap().unwrap();
    real.metadata_document_id = Some("meta-real".to_owned());
    upsert_container(&mut storage, &real).unwrap();
    seed_read_name(&host, "real-folder", "meta-real");
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET access_state_hash = 'ash-real', snapshot_end_version = 'v1'
                    WHERE app_kind = 'container-metadata' AND local_id = 'real-folder'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    seed_held_doc(&host);

    let credentials = actor.credentials_json(RUNTIME_SEED);
    let _ = call_ok(&host, &mut state, "syncInstallCredentials", &credentials);
    assert_eq!(
        get_document_projection(&mut storage, "held-doc")
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some("real-folder"),
        "held doc must be released into confirmed system folder on startup"
    );
}

/// A failed or skipped metadata sync on an unverified remote folder carrying a
/// legacy stored `system_slot` must never release held documents into it.
#[test]
fn failed_metadata_sync_on_unverified_remote_folder_does_not_release_held_doc() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(
        &host,
        &mut state,
        FOLDER_ID,
        Some(ROOT_ID),
        "FalseRole",
        None,
    );
    upsert_synced_ctr(
        &host,
        &mut state,
        "unverified-remote",
        Some(ROOT_ID),
        "LegacyUnverified",
        Some(SLOT),
    );
    let mut storage = HostStoragePort::new(&host);
    save_refuted_container_role(&mut storage, FOLDER_ID, SLOT).unwrap();
    seed_held_doc(&host);

    let released = state.sync.as_mut().unwrap().on_container_name_synced(
        &host,
        "unverified-remote",
        "meta-unverified",
        true,
        1_775_520_000_000,
    );
    assert!(
        !released,
        "unverified remote folder must not release held docs"
    );
    assert_eq!(
        get_document_projection(&mut storage, "held-doc")
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some(FOLDER_ID),
        "held doc must stay in refuted folder until owner is identity-proven"
    );
}
