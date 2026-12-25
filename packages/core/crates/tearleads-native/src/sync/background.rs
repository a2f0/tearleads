//! Background sync coordinator, request parsing, cancellation control, and
//! `mode = "drain"` exit-grace runner for
//! `tearleads_native_engine_run_background_sync` and
//! `tearleads_native_engine_cancel_background_sync`.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_proto::engine::v1 as pb;
use zeroize::Zeroizing;

use super::cold_start::{ColdStartParams, run_cold_start_mode};
use super::proto::{
    decode_rpc_payload, diff_slice_revisions, encode_rpc_request, index_slice_revisions,
};
use crate::engine_entry::NativeEngineEntry;

const DEFAULT_BUDGET_MS: u64 = 25_000;
const MIN_BUDGET_MS: u64 = 500;
const MAX_BUDGET_MS: u64 = 600_000;
pub(crate) const QUIET_SETTLE_MS: u64 = 200;
const DRAIN_POLL_MS: u64 = 40;

/// Terminal outcome of one bounded background sync run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BackgroundSyncOutcome {
    Settled,
    BudgetExhausted,
    Cancelled,
    SignInRequired,
    OfflineOrError,
}

impl BackgroundSyncOutcome {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Settled => "settled",
            Self::BudgetExhausted => "budget_exhausted",
            Self::Cancelled => "cancelled",
            Self::SignInRequired => "sign_in_required",
            Self::OfflineOrError => "offline_or_error",
        }
    }
}

#[derive(Debug)]
struct ActiveRunHandle {
    cancel: Arc<AtomicBool>,
    extra_wake: Option<Arc<Condvar>>,
}

/// Per-handle cancellation coordinator for active background sync runs.
#[derive(Debug, Default)]
pub(crate) struct BackgroundSyncControl {
    active: Mutex<Option<ActiveRunHandle>>,
    wake: Condvar,
}

impl BackgroundSyncControl {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    fn begin_run(self: &Arc<Self>) -> Result<BackgroundRunGuard, String> {
        let mut guard = self
            .active
            .lock()
            .map_err(|_| "Background sync control lock poisoned.".to_owned())?;
        if guard.is_some() {
            return Err("Background sync is already running on this handle.".to_owned());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *guard = Some(ActiveRunHandle {
            cancel: Arc::clone(&cancel),
            extra_wake: None,
        });
        Ok(BackgroundRunGuard {
            control: Arc::clone(self),
            cancel,
        })
    }

    pub(crate) fn attach_wake(&self, extra_wake: Arc<Condvar>) {
        if let Ok(mut guard) = self.active.lock()
            && let Some(active) = guard.as_mut()
        {
            active.extra_wake = Some(extra_wake);
        }
    }

    /// Cancels any active background sync run on this handle and wakes its
    /// coordinator immediately.
    pub(crate) fn request_cancel(&self) {
        if let Ok(guard) = self.active.lock()
            && let Some(active) = guard.as_ref()
        {
            active.cancel.store(true, Ordering::Release);
            self.wake.notify_all();
            if let Some(extra) = active.extra_wake.as_ref() {
                extra.notify_all();
            }
        }
    }

    fn wait_for_cancel(&self, timeout: Duration, cancel: &AtomicBool) {
        if cancel.load(Ordering::Acquire) || timeout.is_zero() {
            return;
        }
        if let Ok(guard) = self.active.lock()
            && !cancel.load(Ordering::Acquire)
        {
            let _ = self.wake.wait_timeout(guard, timeout);
        }
    }
}

pub(crate) struct BackgroundRunGuard {
    pub(crate) control: Arc<BackgroundSyncControl>,
    pub(crate) cancel: Arc<AtomicBool>,
}

impl Drop for BackgroundRunGuard {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
        if let Ok(mut guard) = self.control.active.lock() {
            if let Some(active) = guard.take()
                && let Some(extra) = active.extra_wake
            {
                extra.notify_all();
            }
            self.control.wake.notify_all();
        }
    }
}

enum BackgroundSyncRequest {
    Drain { budget: Duration },
    ColdStart(ColdStartParams),
}

fn req_str<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Result<&'a str, String> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Background sync request missing non-empty '{key}'."))
}

fn parse_request(raw: &[u8]) -> Result<BackgroundSyncRequest, String> {
    let val: Value = serde_json::from_slice(raw)
        .map_err(|err| format!("Invalid background sync request JSON: {err}"))?;
    let obj = val
        .as_object()
        .ok_or_else(|| "Background sync request must be a JSON object.".to_owned())?;
    let budget_ms = obj
        .get("budgetMs")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_BUDGET_MS)
        .clamp(MIN_BUDGET_MS, MAX_BUDGET_MS);
    let budget = Duration::from_millis(budget_ms);
    let mode = obj
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("cold_start");
    if mode == "drain" {
        return Ok(BackgroundSyncRequest::Drain { budget });
    }
    if mode != "cold_start" {
        return Err(format!("Unsupported background sync mode '{mode}'."));
    }
    let api_origin = req_str(obj, "apiOrigin")?.to_owned();
    let app_kind = obj
        .get("appKind")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("documents")
        .to_owned();
    let user_id = req_str(obj, "userId")?.to_owned();
    let device_id = req_str(obj, "deviceId")?.to_owned();
    let auth_token = Zeroizing::new(req_str(obj, "authToken")?.to_owned());
    let issued_at_ms = obj.get("issuedAtMs").and_then(Value::as_u64).unwrap_or(0);
    let credentials_proto = match obj.get("credentialsProtoBase64").and_then(Value::as_str) {
        Some(b64) if !b64.is_empty() => {
            let bytes = decode_canonical_base64(b64)
                .ok_or_else(|| "credentialsProtoBase64 is not canonical base64.".to_owned())?;
            Some(Zeroizing::new(bytes))
        }
        _ => None,
    };
    let initial_crawl = obj
        .get("initialCrawl")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let wait_for_realtime_ack = obj
        .get("waitForRealtimeAck")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(BackgroundSyncRequest::ColdStart(ColdStartParams {
        api_origin,
        app_kind,
        user_id,
        device_id,
        auth_token,
        issued_at_ms,
        credentials_proto,
        budget,
        initial_crawl,
        wait_for_realtime_ack,
    }))
}

pub(crate) fn call_proto<
    Req: tearleads_proto::Message,
    Resp: tearleads_proto::Message + Default,
>(
    entry: &Arc<NativeEngineEntry>,
    method: &str,
    req: &Req,
) -> Result<Resp, String> {
    let encoded = encode_rpc_request(method, req);
    let resp_bytes = {
        let mut inst = entry
            .instance
            .lock()
            .map_err(|_| "Native engine instance lock poisoned.".to_owned())?;
        inst.dispatch_raw(&encoded)
    };
    decode_rpc_payload(&resp_bytes)
}

pub(crate) fn list_revisions(entry: &Arc<NativeEngineEntry>) -> BTreeMap<String, u64> {
    call_proto::<_, pb::ListSliceRevisionsResponse>(
        entry,
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &pb::ListSliceRevisionsRequest {},
    )
    .map(|r| index_slice_revisions(&r))
    .unwrap_or_default()
}

pub(crate) fn has_pending_local_intents(entry: &Arc<NativeEngineEntry>) -> bool {
    let req = pb::GetSliceSnapshotRequest {
        params: Some(pb::get_slice_snapshot_request::Params::SyncQueues(
            pb::SyncQueuesSliceParams {
                lane: None,
                status: Some("pending".to_owned()),
                limit: Some(1),
            },
        )),
    };
    match call_proto::<_, pb::GetSliceSnapshotResponse>(
        entry,
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &req,
    ) {
        Ok(resp) => matches!(
            resp.state,
            Some(pb::get_slice_snapshot_response::State::SyncQueues(sq)) if !sq.intents.is_empty()
        ),
        Err(_) => false,
    }
}

pub(crate) fn status_is_idle(status: &pb::SyncStatus) -> bool {
    status.active_http_request_ids.is_empty()
        && status.pending_document_syncs.is_empty()
        && status.pending_attachment_syncs.is_empty()
        && !status.discovery_http_in_flight
        && !status.root_refresh_in_progress
        && status.session_standing != i32::from(pb::SessionStanding::Renewing)
}

pub(crate) fn encode_result_json(
    outcome: BackgroundSyncOutcome,
    invalidated_slices: &BTreeSet<String>,
    http_completed: u64,
    renewed_token: Option<&str>,
    renewed_two_factor_token: Option<&str>,
) -> Vec<u8> {
    let mut map = serde_json::Map::new();
    map.insert("ok".to_owned(), Value::Bool(true));
    map.insert(
        "outcome".to_owned(),
        Value::String(outcome.as_str().to_owned()),
    );
    map.insert(
        "invalidatedSlices".to_owned(),
        json!(invalidated_slices.iter().collect::<Vec<_>>()),
    );
    map.insert("httpRequestsCompleted".to_owned(), json!(http_completed));
    if let Some(tok) = renewed_token {
        map.insert("renewedAuthToken".to_owned(), Value::String(tok.to_owned()));
    }
    if let Some(tf) = renewed_two_factor_token {
        map.insert(
            "renewedTwoFactorDeviceToken".to_owned(),
            Value::String(tf.to_owned()),
        );
    }
    serde_json::to_vec(&Value::Object(map))
        .unwrap_or_else(|_| b"{\"ok\":true,\"outcome\":\"offline_or_error\"}".to_vec())
}

/// Runs one bounded background sync pass (`cold_start` or `drain`) on `entry`.
pub(crate) fn run_background_sync(
    entry: &Arc<NativeEngineEntry>,
    req_json: &[u8],
) -> Result<Vec<u8>, String> {
    let request = parse_request(req_json)?;
    let run_guard = entry.bg_sync.begin_run()?;
    match request {
        BackgroundSyncRequest::Drain { budget } => Ok(run_drain_mode(entry, &run_guard, budget)),
        BackgroundSyncRequest::ColdStart(params) => {
            if entry.has_active_driver() {
                return Err(
                    "Cannot run cold_start background sync while foreground native sync driver is active on this handle; use mode=\"drain\" or a dedicated handle."
                        .to_owned(),
                );
            }
            run_cold_start_mode(entry, &run_guard, &params)
        }
    }
}

fn run_drain_mode(
    entry: &Arc<NativeEngineEntry>,
    run_guard: &BackgroundRunGuard,
    budget: Duration,
) -> Vec<u8> {
    let before = list_revisions(entry);
    let deadline = Instant::now() + budget;
    let mut quiet_since: Option<Instant> = None;
    let outcome = loop {
        if run_guard.cancel.load(Ordering::Acquire) {
            break BackgroundSyncOutcome::Cancelled;
        }
        let status = call_proto::<_, pb::GetSyncStatusResponse>(
            entry,
            "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
            &pb::GetSyncStatusRequest {},
        )
        .ok()
        .and_then(|resp| resp.status);
        let Some(status) = status else {
            break BackgroundSyncOutcome::Settled;
        };
        if status.lifecycle != i32::from(pb::SyncLifecycle::Active) || !status.authenticated {
            break BackgroundSyncOutcome::Settled;
        }
        if status.session_standing == i32::from(pb::SessionStanding::SignInRequired) {
            break BackgroundSyncOutcome::SignInRequired;
        }
        if status_is_idle(&status) && !has_pending_local_intents(entry) {
            let now = Instant::now();
            let since = *quiet_since.get_or_insert(now);
            if now.duration_since(since) >= Duration::from_millis(QUIET_SETTLE_MS) {
                break BackgroundSyncOutcome::Settled;
            }
        } else {
            quiet_since = None;
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break BackgroundSyncOutcome::BudgetExhausted;
        };
        run_guard.control.wait_for_cancel(
            remaining.min(Duration::from_millis(DRAIN_POLL_MS)),
            &run_guard.cancel,
        );
    };
    let after = list_revisions(entry);
    let invalidated: BTreeSet<String> = diff_slice_revisions(&before, &after).into_iter().collect();
    encode_result_json(outcome, &invalidated, 0, None, None)
}
