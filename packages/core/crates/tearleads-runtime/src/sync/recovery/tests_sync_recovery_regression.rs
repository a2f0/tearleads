//! Regression tests for hydrated empty container metadata skipping, durable
//! outbound write recovery across online/WS-ack transitions, and lane-typed
//! cancellation when credentials are replaced mid-pass. Also covers the end of an
//! old socket that is reported after its replacement was asked for.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::SqlValue;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::coordinator_lanes::SyncLaneKind;
use tearleads_engine::sync::step_doc::DocumentSyncStepMachine;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::queries::tests_query_ops::exec_sql;
use crate::session_state::WasmEngineState;
use crate::sync::sync_effects::{CancelledLiveSync, DocumentSyncOpState, PendingHttpOp};
use crate::sync::sync_state::DriverEvent;
use crate::sync::tests_live_sync::setup_authed_engine;
use crate::sync::tests_live_sync_fixtures::{deliver_http_json, find_http_effect};
use crate::sync::tests_wave8b_runtime::{
    acknowledge_ws, init_authed_sync, seed_container, seed_doc_row, send_known_containers_ack,
};
use crate::test_host::NativeCallbackHost;
use crate::test_host::call_state_ok_result as call_ok;

const NOW_ISO: &str = "2026-04-07T00:00:00.000Z";

fn drain_scheduled_lanes(state: &mut WasmEngineState, now_ms: u64) -> Vec<SyncLaneKind> {
    let rt = state.sync.as_mut().expect("sync runtime");
    let mut out = Vec::new();
    while let Some(admitted) = rt.engine.scheduler_mut().admit_next(now_ms) {
        let kind = admitted.kind.clone();
        rt.engine.settle_lane(&admitted.key, admitted.token);
        out.push(kind);
    }
    out
}

fn insert_queued_update(host: &NativeCallbackHost, id: &str, local_id: &str, update_id: &str) {
    exec_sql(
        host,
        r#"INSERT INTO "document_history_updates"
           (id, app_kind, local_id, update_data, origin, created_at, update_id, rekey_count)
           VALUES (?1, 'documents', ?2, 'AA==', 'local', ?3, ?4, 0)"#,
        vec![
            SqlValue::Text(id.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(NOW_ISO.to_owned()),
            SqlValue::Text(update_id.to_owned()),
        ],
    );
}

fn seed_custom_doc(
    host: &NativeCallbackHost,
    app_kind: &str,
    local_id: &str,
    document_id: Option<&str>,
    snapshot_end_version: &str,
) {
    upsert_document(
        &mut HostStoragePort::new(host),
        &DocumentRecord {
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            document_id: document_id.map(str::to_owned),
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
            snapshot_end_version: snapshot_end_version.to_owned(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: NOW_ISO.to_owned(),
        },
    )
    .unwrap();
}

#[test]
fn hydrated_empty_metadata_doc_does_not_re_enqueue_metadata_sync() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    let _ = drain_scheduled_lanes(&mut state, host.now_ms());

    // Container whose metadata doc has 0 remote updates: snapshot_end_version
    // was written by the initial empty pull while committed_version and
    // display_name remain None.
    seed_container(&host, "c-empty", None);
    seed_custom_doc(
        &host,
        CONTAINER_METADATA_APP_KIND,
        "c-empty",
        Some("meta-c-empty"),
        "empty-vv",
    );

    // Container whose metadata doc has never been hydrated (no documents row).
    seed_container(&host, "c-unhydrated", None);

    // Container with an empty-string snapshot_end_version stub (still unhydrated).
    seed_container(&host, "c-stub", None);
    seed_custom_doc(
        &host,
        CONTAINER_METADATA_APP_KIND,
        "c-stub",
        Some("meta-c-stub"),
        "",
    );

    state
        .sync
        .as_mut()
        .unwrap()
        .enqueue_hydrated_container_followups(
            &host,
            &[
                "c-empty".to_owned(),
                "c-unhydrated".to_owned(),
                "c-stub".to_owned(),
            ],
            &[],
            &[],
        );

    let lanes = drain_scheduled_lanes(&mut state, host.now_ms());
    assert!(
        !lanes.iter().any(|k| matches!(
            k,
            SyncLaneKind::MetadataDocumentSync { container_id, .. } if container_id == "c-empty"
        )),
        "already-hydrated empty metadata doc must not re-enqueue MetadataDocumentSync: {lanes:?}"
    );
    assert!(
        lanes.iter().any(|k| matches!(
            k,
            SyncLaneKind::MetadataDocumentSync { container_id, document_id }
                if container_id == "c-unhydrated" && document_id == "meta-c-unhydrated"
        )),
        "unhydrated container without metadata row must enqueue MetadataDocumentSync: {lanes:?}"
    );
    assert!(
        lanes.iter().any(|k| matches!(
            k,
            SyncLaneKind::MetadataDocumentSync { container_id, document_id }
                if container_id == "c-stub" && document_id == "meta-c-stub"
        )),
        "stub container with empty snapshot_end_version must enqueue MetadataDocumentSync: {lanes:?}"
    );
}

fn reconnect_and_acknowledge_ws(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    online_response: &Value,
) -> Value {
    let ticket_req_id = online_response["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| {
            e["type"] == "sendHttp" && e["url"].as_str().unwrap_or("").contains("/auth/ws-ticket")
        })
        .and_then(|e| e["requestId"].as_u64())
        .expect("ws-ticket request emitted on reconnect");
    let _ = call_ok(
        host,
        state,
        "syncDeliverHttpResponse",
        &json!({
            "requestId": ticket_req_id,
            "status": 200,
            "headers": [{ "name": "content-type", "value": "application/json" }],
            "bodyBase64": encode_canonical_base64(br#"{"ticket":"ws-t2"}"#),
        }),
    );
    let _ = drain_scheduled_lanes(state, host.now_ms());
    let open = call_ok(host, state, "syncOnWsOpen", &json!({}));
    let send_text = open["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendWebSocket")
        .and_then(|e| e["text"].as_str())
        .expect("known_containers declaration on reconnect");
    send_known_containers_ack(host, state, send_text)
}

#[test]
fn queued_outbound_updates_recover_on_online_and_ws_ack() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    let ack = acknowledge_ws(&host, &mut state);
    assert_eq!(ack["realtimeState"], "acknowledged", "ack={ack}");
    let _ = drain_scheduled_lanes(&mut state, host.now_ms());

    // Local-only document (no server document_id) must stay skipped by outbound doc recovery.
    seed_custom_doc(&host, "documents", "loc-only", None, "");
    insert_queued_update(&host, "row-local", "loc-only", "upd-local");

    // Server-backed document with a durable queued update recovers when coming back online.
    seed_doc_row(&host, "loc-1", "srv-1", "vv-1");
    insert_queued_update(&host, "row-1", "loc-1", "upd-1");

    let _ = call_ok(
        &host,
        &mut state,
        "syncSetOnline",
        &json!({ "online": false }),
    );
    let _ = drain_scheduled_lanes(&mut state, host.now_ms());
    let online = call_ok(
        &host,
        &mut state,
        "syncSetOnline",
        &json!({ "online": true }),
    );
    let online_lanes = drain_scheduled_lanes(&mut state, host.now_ms());
    assert!(
        online_lanes.iter().any(|k| matches!(
            k,
            SyncLaneKind::DocumentSync { local_id, document_id }
                if local_id == "loc-1" && document_id == "srv-1"
        )),
        "expected srv-1 recovered on set_online(true), saw {online_lanes:?}"
    );
    assert!(
        !online_lanes.iter().any(|k| matches!(
            k,
            SyncLaneKind::DocumentSync { local_id, .. } if local_id == "loc-only"
        )),
        "local-only doc must not be enqueued as DocumentSync: {online_lanes:?}"
    );

    // A second durable queued update also recovers on InitialAcknowledged after WS reconnect.
    seed_doc_row(&host, "loc-2", "srv-2", "vv-2");
    insert_queued_update(&host, "row-2", "loc-2", "upd-2");
    let reconnect_ack = reconnect_and_acknowledge_ws(&host, &mut state, &online);
    assert_eq!(
        reconnect_ack["realtimeState"], "acknowledged",
        "reconnect_ack={reconnect_ack}"
    );
    let ack_lanes = drain_scheduled_lanes(&mut state, host.now_ms());
    assert!(
        ack_lanes.iter().any(|k| matches!(
            k,
            SyncLaneKind::DocumentSync { local_id, document_id }
                if local_id == "loc-2" && document_id == "srv-2"
        )),
        "expected srv-2 recovered on InitialAcknowledged, saw {ack_lanes:?}"
    );
}

#[test]
fn cancel_inflight_live_sync_distinguishes_metadata_and_document_lanes() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    let rt = state.sync.as_mut().unwrap();

    let mut effects = Vec::new();
    let meta_req_id = rt.driver.alloc_request_id();
    rt.driver.transition(
        DriverEvent::StartHttp(PendingHttpOp::DocumentSync(Box::new(DocumentSyncOpState {
            request_id: meta_req_id,
            admitted_key: "meta:c-1:meta-1".to_owned(),
            admitted_token: 1,
            local_id: "c-1".to_owned(),
            document_id: "meta-1".to_owned(),
            machine: DocumentSyncStepMachine::new(
                CONTAINER_METADATA_APP_KIND.to_owned(),
                "c-1".to_owned(),
                "meta-1".to_owned(),
            ),
            was_queued_for_download: false,
            was_refused: false,
            cancelled: false,
        }))),
        &mut effects,
    );

    let first = rt.driver.cancel_inflight_live_sync();
    assert!(matches!(
        first,
        Some(CancelledLiveSync::MetadataDocument {
            ref container_id,
            ref document_id
        }) if container_id == "c-1" && document_id == "meta-1"
    ));
    // Re-cancelling ignores the already-cancelled flight.
    assert!(rt.driver.cancel_inflight_live_sync().is_none());
}

fn set_online(host: &NativeCallbackHost, state: &mut WasmEngineState, online: bool) -> Value {
    call_ok(host, state, "syncSetOnline", &json!({ "online": online }))
}

/// The page reports the end of a socket when the browser does, which can be after
/// the network is back and the next connection has asked for its ticket.
#[test]
fn a_late_close_of_the_old_socket_does_not_cost_the_new_connection() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    let _ = set_online(&host, &mut state, false);
    let online = set_online(&host, &mut state, true);
    let (ticket_id, _, url, _) = find_http_effect(&online).expect("realtime ticket");
    assert!(url.ends_with("/auth/ws-ticket"), "{url}");

    let _ = call_ok(&host, &mut state, "syncOnWsClose", &json!({ "code": 1000 }));
    let answered = deliver_http_json(
        &host,
        &mut state,
        ticket_id,
        200,
        &json!({ "ticket": "ws-2" }),
    );
    assert_eq!(answered["realtimeState"], "connecting", "{answered}");
    let effects = answered["effects"].as_array().unwrap();
    assert!(
        effects
            .iter()
            .any(|effect| effect["type"] == "connectWebSocket"),
        "{answered}"
    );

    // The new socket's own close still counts.
    let closed = call_ok(&host, &mut state, "syncOnWsClose", &json!({ "code": 1006 }));
    assert_eq!(closed["realtimeState"], "disconnected", "{closed}");
}

/// Work that waits for the new connection must not start on the old one's close.
#[test]
fn a_late_close_of_the_old_socket_leaves_discovery_waiting_for_the_new_one() {
    let (host, mut state, _actor) = setup_authed_engine(true);
    let _ = set_online(&host, &mut state, false);
    let _ = set_online(&host, &mut state, true);
    state.sync.as_mut().unwrap().pending_ack_discovery_recovery = true;

    let _ = call_ok(&host, &mut state, "syncOnWsClose", &json!({ "code": 1000 }));
    let sync = state.sync.as_ref().unwrap();
    assert!(sync.pending_ack_discovery_recovery);
}
