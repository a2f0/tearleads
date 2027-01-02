use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_engine::blobs::BlobError;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorResponse;
use tearleads_sqlite::NativeSqliteConnection;

use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
pub(crate) use crate::test_host_mutations::{
    PurgeRpc, apply_session_req_res_proto, batch_edit, create_child_container_proto,
    create_child_id_proto, create_child_req, decode_send_http_body, delete_container_proto,
    delete_row_edit, empty_trash_proto, expect_local_empty_trash, expect_local_purge_ctr,
    expect_local_purge_doc, find_proto_http, install_blob_key_res_proto, migrate_schema_proto,
    move_container_proto, open_session_proto, open_session_res_proto, patch_fields_edit,
    pending_intent, purge_container_res_proto, purge_document_proto, read_access_req,
    read_document_access_proto, read_folder_access_proto, relink_document_proto, relink_links_req,
    relink_move_req, relink_replace_req, relink_req, remote_container_mutation_res_proto,
    remove_attachments_edit, revoke_container_req, save_doc_proto, save_user_note_proto,
    share_container_req, start_purge_rpc_proto, start_purge_rpc_res_proto,
    sync_deliver_http_error_req_proto, sync_install_credentials_proto,
    sync_install_credentials_res_proto, sync_install_enrolled_creds_proto,
    sync_refresh_root_lane_proto, sync_refresh_root_req, sync_request_crawl_req_proto,
    sync_request_doc_proto, sync_reset_crawl_proto, sync_set_session_req_proto,
    sync_start_session_proto, sync_status_res_proto, upsert_row_edit,
    upsert_synced_container_proto, upsert_synced_ctr_req,
};
pub(crate) use crate::test_host_proto::{
    SeedFolderNote, add_file_edit, apply_session_action_proto, apply_session_edit_proto,
    apply_session_edit_req, assert_proto_cmd_err_tag, assert_proto_err_tag, attachment_input_proto,
    call_proto, call_proto_err, call_proto_ok, call_proto_raw, close_session_proto,
    delete_document_proto, deliver_http_json_proto, deliver_http_with_headers_proto,
    find_send_http_effect, get_blob_thumbnail_proto, get_container_proto, install_blob_key_proto,
    last_remote_workflow_result, list_slice_revisions_proto, nullable_fields,
    open_new_session_proto, open_session_req, purge_container_proto, queue_attachment_sync_proto,
    queue_doc_sync_if_needed_proto, queue_doc_sync_proto, read_blob_proto,
    record_blob_thumbnail_proto, save_doc_proto_req, save_document_proto, save_note_proto,
    search_documents_proto, set_container_primary_doc_proto, set_org_sync_pause_proto,
    set_text_edit, sync_step_proto, upsert_and_save_note_proto, upsert_child_container_proto,
    upsert_container_proto, upsert_container_req_proto, write_blob_proto,
};
// Grouped into short domain re-exports (container/doc/org helpers, sync
// transport/effect helpers, then sync/workflow RPCs) to stay readable and avoid
// multi-line import-list clone matches.
pub(crate) use crate::test_host_status::proto_status_to_test_json;
pub(crate) use crate::test_host_sync::{
    acknowledge_ws_proto, deliver_http_raw_proto, find_scheduled_timer_effect,
    find_send_http_by_url, find_send_ws_text_effect, require_send_http_effect,
    send_known_containers_ack_proto,
};
pub(crate) use crate::test_host_sync::{
    bootstrap_local_root_proto, cancel_container_move_proto, clear_download_history_proto,
    clear_remote_sync_state_proto, clear_session_proto, discard_blocked_container_create_proto,
    ensure_system_container_proto, ensure_system_container_req, list_download_history_proto,
    list_pending_writes_proto, list_security_incidents_proto, open_identity_proto,
    parse_taken_workflow_data, parse_workflow_data_json, read_document_proto,
    record_security_incident_proto, rename_container_proto, restore_document_content_proto,
    set_container_icon_proto, set_identity_account_binding_proto,
};
pub(crate) use crate::test_host_sync::{
    remote_auth_proto, remote_container_mutation_proto, remote_org_proto,
    sync_deliver_http_error_proto, sync_init_origin_proto, sync_install_basic_author_proto,
    sync_logout_proto, sync_logout_with_revoke_proto, sync_on_timer_proto, sync_on_ws_close_proto,
    sync_on_ws_frame_proto, sync_on_ws_open_proto, sync_request_attachment_proto,
    sync_request_crawl_proto, sync_set_online_proto, sync_set_session_proto, sync_status_proto,
    take_remote_data_proto, take_remote_result_proto,
};

pub(crate) struct NativeCallbackHost {
    pub(crate) db: RefCell<NativeSqliteConnection>,
    pub(crate) blobs: RefCell<BTreeMap<String, Vec<u8>>>,
    now_ms: Cell<u64>,
    rng_counter: Cell<u64>,
    has_full_disk: Cell<bool>,
    has_full_sql: Cell<bool>,
    has_full_sql_writes: Cell<bool>,
    has_full_release_savepoint: Cell<bool>,
}

impl NativeCallbackHost {
    pub(crate) fn open_memory() -> Result<Self, Box<dyn std::error::Error>> {
        let conn = NativeSqliteConnection::open_memory()?;
        Ok(Self {
            db: RefCell::new(conn),
            blobs: RefCell::new(BTreeMap::new()),
            now_ms: Cell::new(1_775_044_800_000),
            rng_counter: Cell::new(1),
            has_full_disk: Cell::new(false),
            has_full_sql: Cell::new(false),
            has_full_sql_writes: Cell::new(false),
            has_full_release_savepoint: Cell::new(false),
        })
    }

    pub(crate) fn advance_ms(&self, delta_ms: u64) {
        self.now_ms.set(self.now_ms.get().saturating_add(delta_ms));
    }

    /// Refuses every file from now on.
    pub(crate) fn fill_disk(&self) {
        self.has_full_disk.set(true);
    }

    /// Toggles blob-write `StorageFull` fault injection.
    pub(crate) fn set_disk_full(&self, full: bool) {
        self.has_full_disk.set(full);
    }

    /// Toggles SQL `StorageFull` fault injection for all statements.
    pub(crate) fn set_sql_full(&self, full: bool) {
        self.has_full_sql.set(full);
    }

    /// Toggles SQL `StorageFull` fault injection for mutating statements only
    /// (allowing `SELECT`/`PRAGMA` reads to reach downstream write branches).
    pub(crate) fn set_sql_writes_full(&self, full: bool) {
        self.has_full_sql_writes.set(full);
    }

    /// Toggles `StorageFull` on `RELEASE SAVEPOINT tearleads_remote_wf_step`.
    pub(crate) fn set_release_savepoint_full(&self, full: bool) {
        self.has_full_release_savepoint.set(full);
    }

    /// Makes this host's random bytes differ from those of other hosts.
    pub(crate) fn start_rng_at(&self, counter: u64) {
        self.rng_counter.set(counter);
    }
}

impl EngineHostCallbacks for NativeCallbackHost {
    fn now_ms(&self) -> u64 {
        self.now_ms.get()
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        for slot in dst.iter_mut() {
            let next = self
                .rng_counter
                .get()
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            self.rng_counter.set(next);
            *slot = u8::try_from((next >> 33) & 0xFF).unwrap_or(0);
        }
        Ok(())
    }

    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        let is_read = {
            let trimmed = query.sql.trim_start();
            trimmed.starts_with("SELECT")
                || trimmed.starts_with("select")
                || trimmed.starts_with("PRAGMA")
                || trimmed.starts_with("pragma")
                || trimmed.starts_with("WITH")
        };
        if self.has_full_sql.get()
            || (self.has_full_sql_writes.get() && !is_read)
            || (self.has_full_release_savepoint.get()
                && query.sql.trim() == "RELEASE SAVEPOINT tearleads_remote_wf_step")
        {
            return Err(PortError::StorageFull(
                "SQLITE_FULL: database or disk is full".to_owned(),
            ));
        }
        self.db.borrow_mut().exec(query)
    }

    fn read_blob_direct(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        Ok(self.blobs.borrow().get(storage_key).cloned())
    }

    fn write_blob_direct(&self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        if self.has_full_disk.get() {
            return Err(BlobError::StorageFull("no space left".to_owned()));
        }
        let _ = self
            .blobs
            .borrow_mut()
            .insert(storage_key.to_owned(), bytes.to_vec());
        Ok(())
    }

    fn delete_blob_direct(&self, storage_key: &str) -> Result<(), BlobError> {
        let _ = self.blobs.borrow_mut().remove(storage_key);
        Ok(())
    }
}

pub(crate) fn sync_step_json<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Value {
    proto_status_to_test_json(&sync_step_proto(host, state))
}

pub(crate) fn deliver_http_with_headers_json<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    request_id: u64,
    status: u16,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> Value {
    proto_status_to_test_json(&deliver_http_with_headers_proto(
        host,
        state,
        request_id,
        u32::from(status),
        headers,
        body,
    ))
}

pub(crate) fn setup_migrated_host() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().expect("open in-memory test host");
    let mut state = WasmEngineState::new();
    let _: pb::MigrateSchemaResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &pb::MigrateSchemaRequest {},
    )
    .expect("migrateSchema proto RPC");
    (host, state)
}

pub(crate) fn init_sync_session<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    user_id: &str,
    device_id: &str,
    token: Option<&str>,
) {
    let _ = sync_init_origin_proto(host, state, "https://api.example", None, user_id, device_id);
    if let Some(tok) = token {
        sync_set_session_proto(
            host,
            state,
            user_id,
            tok,
            1_775_044_800_000_u64,
            Some("ws-1"),
        );
    }
}

pub(crate) fn setup_sync_host(
    user_id: &str,
    device_id: &str,
    token: Option<&str>,
) -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = setup_migrated_host();
    init_sync_session(&host, &mut state, user_id, device_id, token);
    (host, state)
}

pub(crate) fn deliver_json_result<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    request_id: u64,
    status: u16,
    body: &Value,
) -> Value {
    proto_status_to_test_json(&deliver_http_json_proto(
        host,
        state,
        request_id,
        u32::from(status),
        body,
    ))
}

pub(crate) fn slice_rev(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    slice: &str,
) -> u64 {
    list_slice_revisions_proto(host, state)
        .into_iter()
        .find(|entry| entry.slice == slice)
        .map(|entry| entry.revision)
        .expect("slice revision u64")
}

fn slice_state(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    params: pb::get_slice_snapshot_request::Params,
) -> pb::get_slice_snapshot_response::State {
    let snapshot: pb::GetSliceSnapshotResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &pb::GetSliceSnapshotRequest {
            params: Some(params),
        },
    )
    .expect("getSliceSnapshot proto RPC");
    snapshot.state.expect("slice state")
}

pub(crate) fn explorer_slice(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    params: pb::ExplorerSliceParams,
) -> pb::ExplorerSliceState {
    let params = pb::get_slice_snapshot_request::Params::Explorer(params);
    match slice_state(host, state, params) {
        pb::get_slice_snapshot_response::State::Explorer(explorer) => explorer,
        other => panic!("expected explorer slice state, got {other:?}"),
    }
}

pub(crate) fn sync_queues_slice(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
) -> pb::SyncQueuesSliceState {
    let params =
        pb::get_slice_snapshot_request::Params::SyncQueues(pb::SyncQueuesSliceParams::default());
    match slice_state(host, state, params) {
        pb::get_slice_snapshot_response::State::SyncQueues(queues) => queues,
        other => panic!("expected sync-queues slice state, got {other:?}"),
    }
}

/// The folders that the explorer finds for `query`, asked for as the app does.
pub(crate) fn explorer_folder_hits(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    query: &str,
) -> Value {
    let mut params = pb::ExplorerSliceParams::default();
    params.search_query = Some(query.to_owned());
    let explorer = explorer_slice(host, state, params);
    Value::Array(
        explorer
            .search_container_ids
            .into_iter()
            .map(Value::String)
            .collect(),
    )
}

/// A host that can fail the statements matching a needle, records every
/// statement it is asked to run, and says whether its SQLite locks per
/// statement.
pub(crate) struct FaultySqlHost {
    pub(crate) inner: NativeCallbackHost,
    pub(crate) fail_matching: Cell<Option<&'static str>>,
    pub(crate) statements: RefCell<Vec<String>>,
    pub(crate) locks_per_statement: Cell<bool>,
}

impl FaultySqlHost {
    pub(crate) fn open_memory() -> Result<Self, Box<dyn std::error::Error>> {
        Ok(Self {
            inner: NativeCallbackHost::open_memory()?,
            fail_matching: Cell::new(None),
            statements: RefCell::new(Vec::new()),
            locks_per_statement: Cell::new(false),
        })
    }
}

impl EngineHostCallbacks for FaultySqlHost {
    fn locks_per_statement(&self) -> bool {
        self.locks_per_statement.get()
    }

    fn now_ms(&self) -> u64 {
        self.inner.now_ms()
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        self.inner.fill_random(dst)
    }

    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        let fault = self.fail_matching.get().and_then(|spec| {
            let (busy, needle) = spec
                .strip_prefix("busy:")
                .map_or((false, spec), |n| (true, n));
            query.sql.contains(needle).then_some(busy)
        });
        self.statements.borrow_mut().push(query.sql.clone());
        if let Some(busy) = fault {
            return Err(if busy {
                PortError::Busy("database is locked".to_owned())
            } else {
                PortError::Io("injected sql fault".to_owned())
            });
        }
        self.inner.exec_sql_direct(query)
    }

    fn read_blob_direct(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        self.inner.read_blob_direct(storage_key)
    }

    fn write_blob_direct(&self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.inner.write_blob_direct(storage_key, bytes)
    }

    fn delete_blob_direct(&self, storage_key: &str) -> Result<(), BlobError> {
        self.inner.delete_blob_direct(storage_key)
    }
}

pub(crate) fn save_test_device_enrollment(
    storage: &mut impl StoragePort,
    trust_domain: &str,
    user_id: &str,
    status: DeviceEnrollmentStatus,
    device_id: &str,
    key_epoch_secrets: String,
    chain_version: i64,
) {
    let row = UserDeviceEnrollment {
        identity_trust_domain: trust_domain.to_owned(),
        user_id: user_id.to_owned(),
        status,
        device_id: device_id.to_owned(),
        signing_public_key: "pub-sign".to_owned(),
        signing_private_key: "SECRET-SIGN-KEY".to_owned(),
        encapsulation_public_key: "pub-enc".to_owned(),
        encapsulation_secret_key: "SECRET-ENC-KEY".to_owned(),
        key_epoch_secrets,
        chain_version,
        chain_state_hash: if chain_version == 0 {
            String::new()
        } else {
            "a".repeat(64)
        },
        updated_at: "2026-04-01T00:00:03Z".to_owned(),
    };
    let _ = save_user_device_enrollment(storage, &row, false).expect("save test enrollment");
}

macro_rules! remote_workflow_ops {
    (
        res: $res_fn:ident,
        req_fn: $req_fn:ident,
        op_fn: $op_fn:ident,
        call: $call_fn:ident,
        rpc: $rpc:literal,
        op: $op_ty:ident,
        req: $req_ty:ident,
        resp: $resp_ty:ident
    ) => {
        pub(crate) fn $res_fn(
            host: &dyn EngineHostCallbacks,
            state: &mut WasmEngineState,
            req: &pb::$req_ty,
        ) -> Result<pb::SyncStatus, ErrorResponse> {
            let resp: pb::$resp_ty = crate::test_host_sync::rpc_res(
                host,
                state,
                crate::test_host_sync::REMOTE_SVC,
                $rpc,
                req,
            )?;
            Ok(resp.status.expect("remote workflow status"))
        }

        pub(crate) fn $req_fn(op: pb::$op_ty) -> pb::$req_ty {
            let mut req = pb::$req_ty::default();
            req.operation = op as i32;
            req
        }

        pub(crate) fn $op_fn(
            host: &dyn EngineHostCallbacks,
            state: &mut WasmEngineState,
            op: pb::$op_ty,
        ) -> pb::SyncStatus {
            $call_fn(host, state, &$req_fn(op))
        }
    };
}

remote_workflow_ops!(
    res: remote_auth_res_proto,
    req_fn: auth_op_req,
    op_fn: auth_op_proto,
    call: remote_auth_proto,
    rpc: "RemoteAuthWorkflow",
    op: RemoteAuthWorkflowOperation,
    req: RemoteAuthWorkflowRequest,
    resp: RemoteAuthWorkflowResponse
);

remote_workflow_ops!(
    res: remote_org_res_proto,
    req_fn: org_op_req,
    op_fn: org_op_proto,
    call: remote_org_proto,
    rpc: "RemoteOrgWorkflow",
    op: RemoteOrgWorkflowOperation,
    req: RemoteOrgWorkflowRequest,
    resp: RemoteOrgWorkflowResponse
);

pub(crate) fn auth_pairing_req(
    op: pb::RemoteAuthWorkflowOperation,
    pairing_id: &str,
    claim_token: Option<&str>,
) -> pb::RemoteAuthWorkflowRequest {
    let mut req = auth_op_req(op);
    req.pairing_id = Some(pairing_id.to_owned());
    req.claim_token = claim_token.map(str::to_owned);
    req
}

pub(crate) fn auth_device_req(
    op: pb::RemoteAuthWorkflowOperation,
    user_id: &str,
    root_pks: (&[u8], &[u8]),
) -> pb::RemoteAuthWorkflowRequest {
    let mut req = auth_op_req(op);
    req.user_id = Some(user_id.to_owned());
    req.signing_public_key = Some(root_pks.0.to_vec());
    req.recovery_public_key = Some(root_pks.1.to_vec());
    req
}

pub(crate) fn enrolled_device_actor() -> pb::RemoteDeviceActor {
    let mut actor = pb::RemoteDeviceActor::default();
    actor.kind = pb::RemoteDeviceActorKind::EnrolledDevice as i32;
    actor
}

pub(crate) fn root_device_actor(root_fp: &str) -> pb::RemoteDeviceActor {
    let mut actor = pb::RemoteDeviceActor::default();
    actor.kind = pb::RemoteDeviceActorKind::Root as i32;
    actor.root_signing_key_fingerprint = Some(root_fp.to_owned());
    actor
}

pub(crate) fn org_sync_read_model_req(
    organization_id: &str,
    requester_user_id: &str,
) -> pb::RemoteOrgWorkflowRequest {
    let mut req = org_op_req(pb::RemoteOrgWorkflowOperation::SyncReadModel);
    req.organization_id = Some(organization_id.to_owned());
    req.requester_user_id = Some(requester_user_id.to_owned());
    req
}

pub(crate) fn org_import_user_req(
    organization_id: Option<&str>,
    user_id: &str,
    provenance: pb::IdentityPinProvenance,
    use_cached_pin: bool,
) -> pb::RemoteOrgWorkflowRequest {
    let mut req = org_op_req(pb::RemoteOrgWorkflowOperation::ImportVerifiedUser);
    req.organization_id = organization_id.map(str::to_owned);
    req.user_id = Some(user_id.to_owned());
    req.provenance = provenance as i32;
    req.use_cached_pin = use_cached_pin;
    req
}

pub(crate) fn org_load_history_page_req(
    organization_id: &str,
    principal_type: &str,
    principal_id: &str,
    pinned_state_hash: &str,
) -> pb::RemoteOrgWorkflowRequest {
    let mut req = org_op_req(pb::RemoteOrgWorkflowOperation::LoadPolicyHistoryPage);
    req.organization_id = Some(organization_id.to_owned());
    req.principal_type = Some(principal_type.to_owned());
    req.principal_id = Some(principal_id.to_owned());
    req.pinned_state_hash = Some(pinned_state_hash.to_owned());
    req
}

pub(crate) fn org_flush_rotation_req(
    organization_id: &str,
    user_id: &str,
    root_pks: (&[u8], &[u8]),
    actor: Option<pb::RemoteDeviceActor>,
) -> pb::RemoteOrgWorkflowRequest {
    let mut req = org_op_req(pb::RemoteOrgWorkflowOperation::FlushPersonalOrgRotation);
    req.organization_id = Some(organization_id.to_owned());
    req.user_id = Some(user_id.to_owned());
    req.root_signing_public_key = Some(root_pks.0.to_vec());
    req.root_recovery_public_key = Some(root_pks.1.to_vec());
    req.actor = actor;
    req
}
