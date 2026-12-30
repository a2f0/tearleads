//! Background sync request parsing, `mode = "drain"` exit-grace runner, and
//! shared helpers for `tearleads_native_engine_run_background_sync`.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_proto::engine::v1 as pb;
use zeroize::{Zeroize as _, Zeroizing};

use super::cold_start::{ColdStartParams, run_cold_start_mode};
use super::handle_mode::BackgroundRunGuard;
use super::proto::{
    decode_rpc_payload, diff_slice_revisions, encode_rpc_request, index_slice_revisions,
};
use super::runtime::NativeSyncDriver;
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

pub(crate) enum BackgroundSyncRequest {
    Drain {
        budget: Duration,
        wake_if_offline: bool,
        initial_crawl: bool,
    },
    ColdStart(ColdStartParams),
}

fn req_str<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Result<&'a str, String> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Background sync request missing non-empty '{key}'."))
}

pub(crate) struct ZeroizingJsonValue(pub(crate) Value);

impl ZeroizingJsonValue {
    fn wipe_secret_keys(&mut self, keys: &[&str]) {
        if let Some(map) = self.0.as_object_mut() {
            for key in keys {
                if let Some(Value::String(secret)) = map.get_mut(*key) {
                    secret.zeroize();
                }
            }
        }
    }
}

impl Drop for ZeroizingJsonValue {
    fn drop(&mut self) {
        self.wipe_secret_keys(&[
            "authToken",
            "credentialsProtoBase64",
            "renewedAuthToken",
            "renewedTwoFactorDeviceToken",
            "token",
            "twoFactorDeviceToken",
        ]);
    }
}

pub(crate) fn parse_request(raw: &[u8]) -> Result<BackgroundSyncRequest, String> {
    let val = ZeroizingJsonValue(
        serde_json::from_slice(raw)
            .map_err(|err| format!("Invalid background sync request JSON: {err}"))?,
    );
    let obj = val
        .0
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
        let wake_if_offline = obj
            .get("wakeIfOffline")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let initial_crawl = obj
            .get("initialCrawl")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        return Ok(BackgroundSyncRequest::Drain {
            budget,
            wake_if_offline,
            initial_crawl,
        });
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
    let transparency_trust_manifest_json = match obj.get("transparencyTrustManifestJson") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => (!s.is_empty()).then(|| s.clone()),
        Some(_) => {
            return Err(
                "Background sync request 'transparencyTrustManifestJson' must be a JSON string."
                    .to_owned(),
            );
        }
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
        transparency_trust_manifest_json,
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
    let encoded = Zeroizing::new(encode_rpc_request(method, req));
    let resp_bytes = Zeroizing::new({
        let mut guard = entry
            .instance
            .lock()
            .map_err(|_| "Native engine instance lock poisoned.".to_owned())?;
        let inst = guard
            .as_mut()
            .ok_or_else(|| "Native engine handle is closed.".to_owned())?;
        inst.dispatch_raw(&encoded)
    });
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

pub(crate) fn has_pending_local_intents(
    entry: &Arc<NativeEngineEntry>,
    remaining: Duration,
    require_credentials: bool,
) -> bool {
    let Ok(guard) = entry.instance.lock() else {
        return false;
    };
    let remaining_ms = u64::try_from(remaining.as_millis()).unwrap_or(u64::MAX);
    guard.as_ref().is_some_and(|inst| {
        inst.state
            .has_runnable_local_intents(&inst.host, remaining_ms, require_credentials)
    })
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
    let wrapped = ZeroizingJsonValue(Value::Object(map));
    serde_json::to_vec(&wrapped.0)
        .unwrap_or_else(|_| b"{\"ok\":true,\"outcome\":\"offline_or_error\"}".to_vec())
}

/// Runs one bounded background sync pass (`cold_start` or `drain`) on `entry`.
pub(crate) fn run_background_sync(
    entry: &Arc<NativeEngineEntry>,
    req_json: &[u8],
) -> Result<Vec<u8>, String> {
    let request = parse_request(req_json)?;
    match request {
        BackgroundSyncRequest::Drain {
            budget,
            wake_if_offline,
            initial_crawl,
        } => {
            let run_guard = entry.sync_state.begin_drain()?;
            run_drain_mode(entry, &run_guard, budget, wake_if_offline, initial_crawl)
        }
        BackgroundSyncRequest::ColdStart(params) => {
            let run_guard = entry.sync_state.begin_cold_start()?;
            run_cold_start_mode(entry, &run_guard, &params)
        }
    }
}

struct RestoreOfflineGuard<'a> {
    entry: &'a Arc<NativeEngineEntry>,
    driver: Option<Arc<NativeSyncDriver>>,
    expected_online_epoch: u64,
}

impl Drop for RestoreOfflineGuard<'_> {
    fn drop(&mut self) {
        let Some(driver) = self.driver.take() else {
            return;
        };
        let req = encode_rpc_request(
            "tearleads.engine.v1.EngineSyncService/SyncSetOnline",
            &pb::SyncSetOnlineRequest { online: false },
        );
        if let Ok(mut guard) = self.entry.instance.lock()
            && self.entry.external_online_epoch.load(Ordering::Acquire)
                == self.expected_online_epoch
            && let Some(inst) = guard.as_mut()
            && inst.state.has_sync_runtime()
            && inst.state.is_sync_online()
        {
            let resp = inst.dispatch_raw(&req);
            let _ = driver.on_proto_call_completed(&req, &resp);
        }
    }
}

fn dispatch_drain_rpc<Req: tearleads_proto::Message>(
    entry: &Arc<NativeEngineEntry>,
    driver: &NativeSyncDriver,
    method: &str,
    req: &Req,
) -> Result<(), String> {
    let encoded = encode_rpc_request(method, req);
    let mut guard = entry
        .instance
        .lock()
        .map_err(|_| "Native engine instance lock poisoned.".to_owned())?;
    let inst = guard
        .as_mut()
        .ok_or_else(|| "Native engine handle is closed.".to_owned())?;
    let resp = inst.dispatch_raw(&encoded);
    let _ = driver.on_proto_call_completed(&encoded, &resp);
    Ok(())
}

/// Temporarily brings a suspended (`online == false`) active foreground handle
/// online for a periodic wakeup, capturing `external_online_epoch` atomically
/// under `entry.instance` so `RestoreOfflineGuard` only restores `online = false`
/// if no foreground `SyncSetOnline` / `SyncInit` / `SyncLogout` intervened.
fn wake_suspended_handle_for_drain<'a>(
    entry: &'a Arc<NativeEngineEntry>,
    driver: &Arc<NativeSyncDriver>,
) -> Result<Option<RestoreOfflineGuard<'a>>, String> {
    let req = encode_rpc_request(
        "tearleads.engine.v1.EngineSyncService/SyncSetOnline",
        &pb::SyncSetOnlineRequest { online: true },
    );
    let mut guard = entry
        .instance
        .lock()
        .map_err(|_| "Native engine instance lock poisoned.".to_owned())?;
    let inst = guard
        .as_mut()
        .ok_or_else(|| "Native engine handle is closed.".to_owned())?;
    if !inst.state.has_sync_runtime() || inst.state.is_sync_online() {
        return Ok(None);
    }
    let expected_online_epoch = entry.external_online_epoch.load(Ordering::Acquire);
    let resp = inst.dispatch_raw(&req);
    let _ = driver.on_proto_call_completed(&req, &resp);
    Ok(Some(RestoreOfflineGuard {
        entry,
        driver: Some(Arc::clone(driver)),
        expected_online_epoch,
    }))
}

fn query_drain_status(
    entry: &Arc<NativeEngineEntry>,
) -> Result<Option<(pb::SyncStatus, bool)>, String> {
    let encoded = encode_rpc_request(
        "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
        &pb::GetSyncStatusRequest {},
    );
    let (resp_bytes, online) = {
        let mut guard = entry
            .instance
            .lock()
            .map_err(|_| "Native engine instance lock poisoned.".to_owned())?;
        let inst = guard
            .as_mut()
            .ok_or_else(|| "Native engine handle is closed.".to_owned())?;
        if !inst.state.has_sync_runtime() {
            return Ok(None);
        }
        let online = inst.state.is_sync_online();
        (inst.dispatch_raw(&encoded), online)
    };
    let resp = decode_rpc_payload::<pb::GetSyncStatusResponse>(&resp_bytes)?;
    Ok(resp.status.map(|status| (status, online)))
}

fn run_drain_mode(
    entry: &Arc<NativeEngineEntry>,
    run_guard: &BackgroundRunGuard,
    budget: Duration,
    wake_if_offline: bool,
    initial_crawl: bool,
) -> Result<Vec<u8>, String> {
    let before = list_revisions(entry);
    let start_http_completed = entry.http_completed_count.load(Ordering::Acquire);
    let deadline = Instant::now() + budget;
    let mut restore_offline_guard: Option<RestoreOfflineGuard<'_>> = None;

    if let Some((initial_status, initial_online)) = query_drain_status(entry)?
        && initial_status.lifecycle == i32::from(pb::SyncLifecycle::Active)
        && initial_status.authenticated
    {
        if !initial_online
            && wake_if_offline
            && let Some(driver) = run_guard.foreground_driver.as_ref()
        {
            restore_offline_guard = wake_suspended_handle_for_drain(entry, driver)?;
        }
        if initial_crawl && let Some(driver) = run_guard.foreground_driver.as_ref() {
            dispatch_drain_rpc(
                entry,
                driver,
                "tearleads.engine.v1.EngineSyncService/SyncRequestCrawl",
                &pb::SyncRequestCrawlRequest::default(),
            )?;
            dispatch_drain_rpc(
                entry,
                driver,
                "tearleads.engine.v1.EngineSyncService/SyncStep",
                &pb::SyncStepRequest {},
            )?;
        }
    }

    let mut quiet_since: Option<Instant> = None;
    let outcome = loop {
        if run_guard.cancel.load(Ordering::Acquire) {
            break BackgroundSyncOutcome::Cancelled;
        }
        let Some((status, online)) = query_drain_status(entry)? else {
            break BackgroundSyncOutcome::Settled;
        };
        if (status.lifecycle != i32::from(pb::SyncLifecycle::Active) || !status.authenticated)
            && status.active_http_request_ids.is_empty()
        {
            break BackgroundSyncOutcome::Settled;
        }
        if status.session_standing == i32::from(pb::SessionStanding::SignInRequired) {
            break BackgroundSyncOutcome::SignInRequired;
        }
        if status.lifecycle == i32::from(pb::SyncLifecycle::Active) && !online {
            break BackgroundSyncOutcome::OfflineOrError;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if status_is_idle(&status) && !has_pending_local_intents(entry, remaining, false) {
            let now = Instant::now();
            let since = *quiet_since.get_or_insert(now);
            if now.duration_since(since) >= Duration::from_millis(QUIET_SETTLE_MS) {
                break BackgroundSyncOutcome::Settled;
            }
        } else {
            quiet_since = None;
        }
        if remaining.is_zero() {
            break BackgroundSyncOutcome::BudgetExhausted;
        }
        run_guard.state.wait_for_bg_cancel(
            remaining.min(Duration::from_millis(DRAIN_POLL_MS)),
            &run_guard.cancel,
        );
    };
    drop(restore_offline_guard);
    let after = list_revisions(entry);
    let invalidated: BTreeSet<String> = diff_slice_revisions(&before, &after).into_iter().collect();
    let http_completed = entry
        .http_completed_count
        .load(Ordering::Acquire)
        .saturating_sub(start_http_completed);
    Ok(encode_result_json(
        outcome,
        &invalidated,
        http_completed,
        None,
        None,
    ))
}
