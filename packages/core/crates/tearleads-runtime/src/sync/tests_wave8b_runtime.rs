//! Targeted Wave 8B runtime tests for `tearleads-engine-wasm`:
//! offline/online suspension preserving warm executor caches, deferred
//! `pending_ack_discovery_recovery` until `InitialAcknowledged`, covered vs
//! uncovered `request_document_sync_if_needed`, `warm_cids`-gated metadata
//! prefetch, container-authoritative `organizationId` inheritance, security
//! incident slice bumping, org sync pause/resume, and `purgeDocument`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::HashMap;

use serde_json::json;
use tearleads_client::ports::SqlValue;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, get_document_projection,
    replace_document_container_links, upsert_document,
};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, save_container_sync_watermark,
};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::queries::tests_query_ops::exec_sql;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, acknowledge_ws_proto, assert_proto_err_tag, call_proto_err, call_proto_ok,
    save_doc_proto_req, save_document_proto, save_note_proto, set_org_sync_pause_proto,
    setup_migrated_host, slice_rev, sync_init_origin_proto, sync_install_basic_author_proto,
    sync_set_online_proto, sync_set_session_proto, sync_step_proto,
};

const NOW_ISO: &str = "2026-04-07T00:00:00.000Z";

pub(crate) fn seed_container(host: &NativeCallbackHost, cid: &str, parent: Option<&str>) {
    seed_container_with_slot(host, cid, parent, None, None);
}

fn seed_container_with_slot(
    host: &NativeCallbackHost,
    cid: &str,
    parent: Option<&str>,
    system_slot: Option<String>,
    server_ts: Option<&str>,
) {
    upsert_container(
        &mut HostStoragePort::new(host),
        &ContainerRecord {
            id: cid.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: parent.map(str::to_owned),
            metadata_document_id: Some(format!("meta-{cid}")),
            system_slot,
            display_name: None,
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: parent.is_none(),
            local_created_at: NOW_ISO.to_owned(),
            local_updated_at: NOW_ISO.to_owned(),
            server_created_at: server_ts.map(str::to_owned),
            server_updated_at: server_ts.map(str::to_owned),
        },
    )
    .unwrap();
}

pub(crate) fn seed_doc_row(host: &NativeCallbackHost, local_id: &str, doc_id: &str, snap_vv: &str) {
    let _ = upsert_document(
        &mut HostStoragePort::new(host),
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(doc_id.to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: Some(snap_vv.to_owned()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: snap_vv.to_owned(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: NOW_ISO.to_owned(),
        },
    )
    .unwrap();
}

pub(crate) fn init_authed_sync(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let now_ms = host.now_ms();
    let _: pb::MigrateSchemaResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &pb::MigrateSchemaRequest {},
    );
    let _ = sync_init_origin_proto(
        host,
        state,
        "https://api.example",
        Some("documents"),
        "user-1",
        "dev-1",
    );
    sync_set_session_proto(host, state, "user-1", "tok-1", now_ms, Some("ws-t1"));
    let (pk, sk) = ml_dsa87_keygen(&[0x55; 32]).unwrap();
    sync_install_basic_author_proto(
        host,
        state,
        "seed-sync-1",
        "org-1",
        "user-1",
        "dev-1",
        (&pk, &sk),
    );
}

#[test]
fn sync_set_online_suspends_and_resumes_preserving_warm_executor_caches() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    state
        .sync
        .as_mut()
        .unwrap()
        .executor
        .as_mut()
        .unwrap()
        .prime_verified_container_projection(
            "c-warm".to_owned(),
            json!({ "path": [{ "state": { "containerId": "c-warm" } }] }),
        );
    let _ = sync_set_online_proto(&host, &mut state, false);
    let rt = state.sync.as_ref().unwrap();
    assert!(!rt.online);
    assert!(
        rt.executor
            .as_ref()
            .unwrap()
            .cached_verified_container_projection("c-warm")
            .is_some()
    );
    let _ = sync_set_online_proto(&host, &mut state, true);
    let rt = state.sync.as_ref().unwrap();
    assert!(rt.online);
    assert!(
        rt.executor
            .as_ref()
            .unwrap()
            .cached_verified_container_projection("c-warm")
            .is_some()
    );
}

#[test]
fn pending_ack_discovery_recovery_defers_until_ws_initial_acknowledged() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);

    seed_doc_row(&host, "loc-att", "doc-att", "vv-1");
    {
        let mut storage = HostStoragePort::new(&host);
        record_attachment_slots(
            &mut storage,
            "documents",
            "loc-att",
            "doc-att",
            &["slot-1".to_owned()],
            NOW_ISO,
        )
        .unwrap();
    }

    let rt = state.sync.as_mut().unwrap();
    rt.pending_ack_discovery_recovery = true;
    assert!(rt.pending_attachment_syncs.is_empty());

    let _ = sync_step_proto(&host, &mut state);
    assert!(state.sync.as_ref().unwrap().pending_ack_discovery_recovery);
    let ack_status = acknowledge_ws_proto(&host, &mut state);
    let rt_after = state.sync.as_ref().unwrap();
    assert!(!rt_after.pending_ack_discovery_recovery);
    assert!(
        !ack_status.pending_attachment_syncs.is_empty()
            || !ack_status.effects.is_empty()
            || format!("{:?}", rt_after.engine.scheduler()).contains("loc-att"),
    );
}

pub(crate) fn open_acknowledged_sync() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    let ack = acknowledge_ws_proto(&host, &mut state);
    assert_eq!(
        ack.realtime_state,
        i32::from(pb::RealtimeState::Acknowledged),
        "ack={ack:?}"
    );
    (host, state)
}

/// A device that `c-cov` tells about each change of its document `doc-cov`.
pub(crate) fn covered_document() -> (NativeCallbackHost, WasmEngineState) {
    let (host, state) = open_acknowledged_sync();

    seed_container(&host, "c-cov", None);
    seed_doc_row(&host, "loc-cov", "doc-cov", "vv-cov");
    let mut storage = HostStoragePort::new(&host);
    replace_document_container_links(&mut storage, "doc-cov", &["c-cov"], NOW_ISO).unwrap();
    let lane = ContainerSyncLane::Documents("c-cov".to_owned());
    let watermark = ContainerSyncWatermark {
        watermark_updated_at: NOW_ISO.to_owned(),
        watermark_id: "wm-1".to_owned(),
        updated_at: NOW_ISO.to_owned(),
    };
    let since = Some(NOW_ISO);
    assert!(save_container_sync_watermark(&mut storage, &lane, &watermark, since).unwrap());
    (host, state)
}

fn request_doc_sync_if_needed(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    document_id: &str,
) {
    let _: pb::SyncRequestDocumentSyncResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineSyncService/SyncRequestDocumentSync",
        &pb::SyncRequestDocumentSyncRequest {
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            if_needed: true,
        },
    );
}

#[test]
fn request_document_sync_if_needed_skips_covered_doc_and_queues_uncovered_doc() {
    let (host, mut state) = covered_document();
    record_attachment_slots(
        &mut HostStoragePort::new(&host),
        "documents",
        "loc-cov",
        "doc-cov",
        &["slot-unhyd".to_owned()],
        NOW_ISO,
    )
    .unwrap();

    request_doc_sync_if_needed(&host, &mut state, "loc-cov", "doc-cov");
    let sched_cov = format!("{:?}", state.sync.as_ref().unwrap().engine.scheduler());
    assert!(
        !sched_cov.contains("DocumentSync { local_id: \"loc-cov\""),
        "unexpected DocumentSync in {sched_cov}"
    );
    assert!(sched_cov.contains("AttachmentSync { local_id: \"loc-cov\""));

    request_doc_sync_if_needed(&host, &mut state, "loc-uncov", "doc-uncov");
    let sched_uncov = format!("{:?}", state.sync.as_ref().unwrap().engine.scheduler());
    assert!(sched_uncov.contains("DocumentSync { local_id: \"loc-uncov\""));
}

#[test]
fn select_meta_prefetch_targets_respects_warm_cids_gating() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    for (cid, parent) in [
        ("c-root", None),
        ("c-child", Some("c-root")),
        ("c-cold", None),
    ] {
        seed_container(&host, cid, parent);
    }
    let rt = state.sync.as_mut().unwrap();
    let _ = rt
        .engine
        .held_citations_mut()
        .insert_kek_level(json!({ "containerId": "c-root" }))
        .unwrap();
    let ready = vec![
        (true, "c-child".to_owned(), "meta-c-child".to_owned()),
        (true, "c-cold".to_owned(), "meta-c-cold".to_owned()),
        (false, "loc-note".to_owned(), "doc-note".to_owned()),
    ];
    let selected = rt.select_meta_prefetch_targets(
        &host,
        CONTAINER_METADATA_APP_KIND,
        "c-root",
        "meta-c-root",
        &ready,
    );
    assert_eq!(
        selected,
        vec![("c-child".to_owned(), "meta-c-child".to_owned())]
    );
}

fn assert_incidents_and_org_pause(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let mon_before = slice_rev(host, state, "system-monitor");
    let _: pb::RecordSecurityIncidentResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineOrgService/RecordSecurityIncident",
        &pb::RecordSecurityIncidentRequest {
            code: "manifest_tampered".to_owned(),
            operation: "verify".to_owned(),
            object_kind: "document".to_owned(),
            object_id: Some("loc-inherit".to_owned()),
            organization_id: Some("org-alpha".to_owned()),
            trust_domain: None,
            evidence_hashes: HashMap::new(),
            detected_at: None,
            last_detected_at: None,
            occurrence_count: None,
        },
    );
    assert!(slice_rev(host, state, "system-monitor") > mon_before);
    let incidents: pb::ListSecurityIncidentsResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineOrgService/ListSecurityIncidents",
        &pb::ListSecurityIncidentsRequest { limit: None },
    );
    assert_eq!(incidents.incidents.len(), 1);

    for (paused, expected) in [(true, true), (false, false)] {
        set_org_sync_pause_proto(host, state, "org-alpha", paused);
        let list: pb::ListOrgSyncPausesResponse = call_proto_ok(
            host,
            state,
            "tearleads.engine.v1.EngineOrgService/ListOrgSyncPauses",
            &pb::ListOrgSyncPausesRequest {},
        );
        let has = list
            .paused_organization_ids
            .iter()
            .any(|p| p == "org-alpha");
        assert_eq!(has, expected);
    }
}

#[test]
fn container_org_inheritance_incidents_org_pause_and_purge_document() {
    let (host, mut state) = setup_migrated_host();

    let mut boot_req = pb::BootstrapLocalRootContainerRequest::default();
    boot_req.container_id = Some("root-alpha".to_owned());
    boot_req.organization_id = Some("org-alpha".to_owned());
    let _: pb::BootstrapLocalRootContainerResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineContainerService/BootstrapLocalRootContainer",
        &boot_req,
    );
    let save_req = save_doc_proto_req(
        "loc-inherit",
        "seed-1",
        Some("root-alpha"),
        Some("org-caller-wrong"),
        Some("note"),
        Some("hello"),
    );
    let _ = save_document_proto(&host, &mut state, &save_req);
    {
        let mut storage = HostStoragePort::new(&host);
        let proj = get_document_projection(&mut storage, "loc-inherit")
            .unwrap()
            .expect("saved document must have a projection row");
        assert_eq!(
            proj.organization_id.as_deref(),
            Some("org-alpha"),
            "document save must inherit organizationId authoritatively from container"
        );
    }

    assert_incidents_and_org_pause(&host, &mut state);

    // Local-only document purges directly; synced doc refuses mismatched documentId.
    save_note_proto(&host, &mut state, "loc-tmp", "root-alpha", "seed-1", "temp");
    let _: pb::PurgeDocumentResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/PurgeDocument",
        &pb::PurgeDocumentRequest {
            local_id: "loc-tmp".to_owned(),
            ..Default::default()
        },
    );
    assert!(
        get_document(&mut HostStoragePort::new(&host), "documents", "loc-tmp")
            .unwrap()
            .is_none()
    );

    exec_sql(
        &host,
        r#"UPDATE "documents" SET document_id = ?1 WHERE app_kind = 'documents' AND local_id = ?2"#,
        vec![
            SqlValue::Text("doc-server-1".to_owned()),
            SqlValue::Text("loc-inherit".to_owned()),
        ],
    );
    let bad = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/PurgeDocument",
        &pb::PurgeDocumentRequest {
            local_id: "loc-inherit".to_owned(),
            document_id: Some("doc-other".to_owned()),
            ..Default::default()
        },
    );
    assert_proto_err_tag(&bad, ErrorCode::InvalidArgument, "invalid_input");
}

fn seed_cold_pairing_folder_and_doc_fixture(host: &NativeCallbackHost) {
    use tearleads_core::keying::container::{
        derive_organization_metadata_container_system_slot,
        derive_organization_roster_profile_container_system_slot,
    };

    let org_meta_slot = derive_organization_metadata_container_system_slot("org-1").unwrap();
    let roster_slot = derive_organization_roster_profile_container_system_slot("org-1").unwrap();
    // Choose a high UUID for personal root so naive `c.id ASC` ordering puts it last.
    seed_container_with_slot(
        host,
        "c-00-org-meta",
        None,
        Some(org_meta_slot),
        Some(NOW_ISO),
    );
    seed_container_with_slot(host, "c-01-roster", None, Some(roster_slot), Some(NOW_ISO));
    seed_container_with_slot(host, "c-zz-root", None, None, Some(NOW_ISO));
    seed_container_with_slot(host, "c-10-family", Some("c-zz-root"), None, Some(NOW_ISO));
    seed_container_with_slot(
        host,
        "c-20-photos",
        Some("c-10-family"),
        None,
        Some(NOW_ISO),
    );

    for i in 0..45 {
        let local_id = format!("loc-doc-{i:02}");
        let doc_id = format!("doc-{i:02}");
        seed_doc_row(host, &local_id, &doc_id, "");
        replace_document_container_links(
            &mut HostStoragePort::new(host),
            &doc_id,
            &["c-10-family"],
            NOW_ISO,
        )
        .unwrap();
    }
}

#[test]
fn cold_pairing_hydrates_root_and_folder_metadata_before_documents_and_prefetches_siblings() {
    use tearleads_engine::sync::coordinator::SyncLaneKind;

    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    seed_cold_pairing_folder_and_doc_fixture(&host);

    let rt = state.sync.as_mut().unwrap();
    // Enqueue 45 unhydrated documents + unhydrated container metadata + uncrawled containers.
    {
        let mut storage = HostStoragePort::new(&host);
        rt.enqueue_durable_discovery_syncs(&mut storage);
    }

    // With root warm, prefetch selection for a child folder must include nested sibling
    // folder metadata even though 45 `DocumentSync` lanes are queued ahead alphabetically.
    let _ = rt
        .engine
        .held_citations_mut()
        .insert_kek_level(json!({ "containerId": "c-zz-root" }))
        .unwrap();
    let prefetches = rt.select_doc_sync_prefetches(
        &host,
        host.now_ms(),
        CONTAINER_METADATA_APP_KIND,
        "c-10-family",
        "meta-c-10-family",
    );
    assert!(
        prefetches
            .meta_containers
            .contains(&("c-20-photos".to_owned(), "meta-c-20-photos".to_owned())),
        "expected sibling/nested metadata prefetch despite 45 queued documents: {:?}",
        prefetches.meta_containers
    );

    // Drain structural lanes (ContainerDocuments / restorations / intents) first,
    // then verify Document-phase admission order hydrates data root FIRST, then top-level
    // child, then nested subfolder, then reserved org roots, and only then the 45 documents.
    let mut doc_phase_kinds = Vec::new();
    while doc_phase_kinds.len() < 6 {
        let lane = rt.engine.scheduler_mut().admit_next(host.now_ms()).unwrap();
        if !matches!(
            lane.kind,
            SyncLaneKind::ContainerDocuments { .. }
                | SyncLaneKind::ContainerParent { .. }
                | SyncLaneKind::ContainerRestorations
                | SyncLaneKind::LocalIntents
        ) {
            doc_phase_kinds.push(lane.kind.clone());
        }
        rt.engine.settle_lane(&lane.key, lane.token);
    }
    assert_eq!(
        doc_phase_kinds[0],
        SyncLaneKind::MetadataDocumentSync {
            container_id: "c-zz-root".to_owned(),
            document_id: "meta-c-zz-root".to_owned(),
        }
    );
    assert_eq!(
        doc_phase_kinds[1],
        SyncLaneKind::MetadataDocumentSync {
            container_id: "c-10-family".to_owned(),
            document_id: "meta-c-10-family".to_owned(),
        }
    );
    assert_eq!(
        doc_phase_kinds[2],
        SyncLaneKind::MetadataDocumentSync {
            container_id: "c-20-photos".to_owned(),
            document_id: "meta-c-20-photos".to_owned(),
        }
    );
    assert!(matches!(
        doc_phase_kinds[3],
        SyncLaneKind::MetadataDocumentSync { ref container_id, .. }
            if container_id == "c-00-org-meta" || container_id == "c-01-roster"
    ));
    assert!(matches!(
        doc_phase_kinds[4],
        SyncLaneKind::MetadataDocumentSync { ref container_id, .. }
            if container_id == "c-00-org-meta" || container_id == "c-01-roster"
    ));
    assert!(matches!(
        doc_phase_kinds[5],
        SyncLaneKind::DocumentSync { .. }
    ));
}
