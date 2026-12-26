//! Non-blocking HTTP worker and WebSocket dial helpers used by the foreground
//! [`super::runtime::NativeSyncDriver`] event loop.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;

use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_host::http_port::NativeHttpPort;
use tearleads_proto::engine::v1 as pb;

use super::events::{EpochEventSink, HttpMetricOutcome, NativePushEvent};
use super::proto::{build_http_request, extract_server_timing, organizations_refused_for_payment};
use super::runtime::{CompletedHttp, DriverShared};
use super::worker::{
    apply_callback_status, dispatch_engine_callback_checked, is_generation_current,
};
use super::ws_state::DriverLoopState;
use crate::engine_entry::NativeEngineEntry;

pub(crate) const MAX_CONCURRENT_HTTP_WORKERS: usize = 16;

/// RAII guard decrementing an active HTTP worker counter even if a thread panics.
pub(crate) struct WorkerCounterGuard(pub(crate) Arc<AtomicUsize>);

impl Drop for WorkerCounterGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Returns the pinned [`NativeHttpPort`] configured via `enable_native_sync`
/// (`apiOrigin`) or a successful `SyncInit`. Fails closed when unset so no
/// request can synthesize a per-URL port and bypass cross-origin `Authorization`
/// refusal.
fn acquire_http_port(
    shared: &Arc<Mutex<DriverShared>>,
    generation: u64,
    request_id: u64,
    cancel: &Arc<AtomicBool>,
) -> Option<Result<Arc<NativeHttpPort>, String>> {
    let mut guard = shared.lock().ok()?;
    if guard.shutdown || guard.generation != generation {
        return None;
    }
    match guard.http_port.clone() {
        Some(port) => {
            guard.in_flight_http.insert(request_id, Arc::clone(cancel));
            Some(Ok(port))
        }
        None => Some(Err(
            "Native sync HTTP origin is not configured; call SyncInit or pass apiOrigin."
                .to_owned(),
        )),
    }
}

pub(crate) fn spawn_http_effect(
    state: &DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &EpochEventSink,
    generation: u64,
    effect: &pb::SendHttpEffect,
) {
    let (request, max_bytes, method_label) = match build_http_request(effect) {
        Ok(parts) => parts,
        Err(msg) => {
            events.push(NativePushEvent::HttpMetricStart {
                request_id: effect.request_id,
                method: "GET".to_owned(),
                url: effect.url.clone(),
            });
            enqueue_immediate_http_error(
                shared,
                wake,
                events,
                generation,
                effect.request_id,
                HttpMethod::Get,
                "GET",
                effect.url.clone(),
                PortError::InvalidInput(msg),
            );
            return;
        }
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let Some(port_res) = acquire_http_port(shared, generation, effect.request_id, &cancel) else {
        return;
    };
    events.push(NativePushEvent::HttpMetricStart {
        request_id: effect.request_id,
        method: method_label.to_owned(),
        url: request.url.clone(),
    });
    let http_port = match port_res {
        Ok(port) => port,
        Err(msg) => {
            enqueue_immediate_http_error(
                shared,
                wake,
                events,
                generation,
                effect.request_id,
                request.method,
                method_label,
                request.url,
                PortError::InvalidInput(msg),
            );
            return;
        }
    };

    let active_counter = Arc::clone(&state.http_workers_active);
    if active_counter.fetch_add(1, Ordering::AcqRel) >= MAX_CONCURRENT_HTTP_WORKERS {
        active_counter.fetch_sub(1, Ordering::AcqRel);
        if let Ok(mut guard) = shared.lock() {
            guard.in_flight_http.remove(&effect.request_id);
        }
        enqueue_immediate_http_error(
            shared,
            wake,
            events,
            generation,
            effect.request_id,
            request.method,
            method_label,
            request.url,
            PortError::Busy("Native sync HTTP worker capacity reached.".to_owned()),
        );
        return;
    }

    let req_id = effect.request_id;
    launch_http_worker_thread(
        &active_counter,
        shared,
        wake,
        events,
        http_port,
        request,
        max_bytes,
        generation,
        req_id,
        method_label,
        cancel,
    );
}

#[allow(clippy::too_many_arguments)]
fn launch_http_worker_thread(
    active_counter: &Arc<std::sync::atomic::AtomicUsize>,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &EpochEventSink,
    http_port: Arc<NativeHttpPort>,
    request: tearleads_client::ports::HttpRequest,
    max_bytes: usize,
    generation: u64,
    req_id: u64,
    method_label: &'static str,
    cancel: Arc<AtomicBool>,
) {
    let url_fallback = request.url.clone();
    let method_fallback = request.method;
    let worker_shared = Arc::clone(shared);
    let worker_wake = Arc::clone(wake);
    let worker_events = events.clone();
    let counter_guard = WorkerCounterGuard(Arc::clone(active_counter));
    let spawn_res = thread::Builder::new()
        .name(format!("tearleads-http-{req_id}"))
        .spawn(move || {
            let result = http_port.send_with_max_bytes(&request, max_bytes);
            drop(counter_guard);
            if cancel.load(Ordering::Acquire) {
                emit_cancelled_metric(&worker_events, req_id, method_label, request.url);
                return;
            }
            if let Ok(mut guard) = worker_shared.lock() {
                if guard.shutdown || guard.generation != generation {
                    emit_cancelled_metric(&worker_events, req_id, method_label, request.url);
                    return;
                }
                guard.completed_http.push_back(CompletedHttp {
                    generation,
                    request_id: req_id,
                    method: request.method,
                    method_label,
                    url: request.url,
                    cancel,
                    result,
                });
                worker_wake.notify_all();
            }
        });
    if let Err(err) = spawn_res {
        if let Ok(mut guard) = shared.lock() {
            guard.in_flight_http.remove(&req_id);
        }
        enqueue_immediate_http_error(
            shared,
            wake,
            events,
            generation,
            req_id,
            method_fallback,
            method_label,
            url_fallback,
            PortError::Network(format!("Failed to spawn HTTP worker thread: {err}")),
        );
    }
}

pub(crate) fn emit_cancelled_metric(
    events: &EpochEventSink,
    request_id: u64,
    method_label: &str,
    url: String,
) {
    events.push(NativePushEvent::HttpMetricFinish {
        request_id,
        method: method_label.to_owned(),
        url,
        outcome: HttpMetricOutcome::Cancelled,
        status: None,
        server_timing: None,
    });
}

#[allow(clippy::too_many_arguments)]
fn enqueue_immediate_http_error(
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &EpochEventSink,
    generation: u64,
    request_id: u64,
    method: HttpMethod,
    method_label: &'static str,
    url: String,
    err: PortError,
) {
    let Ok(mut guard) = shared.lock() else {
        emit_cancelled_metric(events, request_id, method_label, url);
        return;
    };
    if guard.shutdown || guard.generation != generation {
        emit_cancelled_metric(events, request_id, method_label, url);
        return;
    }
    let cancel = Arc::new(AtomicBool::new(false));
    guard.in_flight_http.insert(request_id, Arc::clone(&cancel));
    guard.completed_http.push_back(CompletedHttp {
        generation,
        request_id,
        method,
        method_label,
        url,
        cancel,
        result: Err(err),
    });
    wake.notify_all();
}

fn release_in_flight_http(
    shared: &Arc<Mutex<DriverShared>>,
    request_id: u64,
    cancel: &Arc<AtomicBool>,
) {
    if let Ok(mut g) = shared.lock()
        && let Some(slot) = g.in_flight_http.get(&request_id)
        && Arc::ptr_eq(slot, cancel)
    {
        g.in_flight_http.remove(&request_id);
    }
}

pub(crate) fn handle_completed_http(
    entry: &Arc<NativeEngineEntry>,
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &EpochEventSink,
    completed: CompletedHttp,
) {
    let CompletedHttp {
        generation,
        request_id,
        method,
        method_label,
        url,
        cancel,
        result,
    } = completed;
    let still_current = shared
        .lock()
        .is_ok_and(|g| !g.shutdown && g.generation == generation);
    if cancel.load(Ordering::Acquire) || !still_current {
        release_in_flight_http(shared, request_id, &cancel);
        emit_cancelled_metric(events, request_id, method_label, url);
        return;
    }
    match result {
        Ok(resp) => deliver_http_ok(
            entry,
            state,
            shared,
            wake,
            events,
            generation,
            request_id,
            method,
            method_label,
            &url,
            &cancel,
            resp,
        ),
        Err(err) => deliver_http_err(
            entry,
            state,
            shared,
            wake,
            events,
            generation,
            request_id,
            method_label,
            url,
            &cancel,
            &err,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn deliver_http_ok(
    entry: &Arc<NativeEngineEntry>,
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &EpochEventSink,
    generation: u64,
    request_id: u64,
    method: HttpMethod,
    method_label: &'static str,
    url: &str,
    cancel: &Arc<AtomicBool>,
    resp: HttpResponse,
) {
    let status_code = resp.status;
    let server_timing = extract_server_timing(&resp.headers);
    let outcome = if (200..400).contains(&status_code) {
        HttpMetricOutcome::Succeeded
    } else {
        HttpMetricOutcome::Failed
    };
    let payment_orgs = organizations_refused_for_payment(method, url, status_code, &resp.body);
    let deliver_req = pb::SyncDeliverHttpResponseRequest {
        request_id,
        status: u32::from(status_code),
        headers: resp
            .headers
            .into_iter()
            .map(|h| pb::SyncHttpHeader {
                name: h.name,
                value: h.value,
            })
            .collect(),
        body: resp.body,
    };
    let delivered = dispatch_engine_callback_checked(
        entry,
        shared,
        generation,
        Some(cancel.as_ref()),
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &deliver_req,
    );
    release_in_flight_http(shared, request_id, cancel);
    let Some((status, dirty)) = delivered else {
        emit_cancelled_metric(events, request_id, method_label, url.to_owned());
        return;
    };
    if !is_generation_current(shared, generation) {
        emit_cancelled_metric(events, request_id, method_label, url.to_owned());
        return;
    }
    events.push(NativePushEvent::HttpMetricFinish {
        request_id,
        method: method_label.to_owned(),
        url: url.to_owned(),
        outcome,
        status: Some(status_code),
        server_timing,
    });
    for org_id in payment_orgs {
        events.push(NativePushEvent::PaymentRequired {
            organization_id: org_id,
        });
    }
    apply_callback_status(
        entry, state, shared, wake, events, generation, &status, dirty,
    );
}

#[allow(clippy::too_many_arguments)]
fn deliver_http_err(
    entry: &Arc<NativeEngineEntry>,
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &EpochEventSink,
    generation: u64,
    request_id: u64,
    method_label: &'static str,
    url: String,
    cancel: &Arc<AtomicBool>,
    err: &PortError,
) {
    let response_rejected = matches!(err, PortError::Io(_) | PortError::InvalidInput(_));
    let deliver_req = pb::SyncDeliverHttpErrorRequest {
        request_id,
        message: err.to_string(),
        response_rejected,
    };
    let delivered = dispatch_engine_callback_checked(
        entry,
        shared,
        generation,
        Some(cancel.as_ref()),
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpError",
        &deliver_req,
    );
    release_in_flight_http(shared, request_id, cancel);
    let Some((status, dirty)) = delivered else {
        emit_cancelled_metric(events, request_id, method_label, url);
        return;
    };
    events.push(NativePushEvent::HttpMetricFinish {
        request_id,
        method: method_label.to_owned(),
        url,
        outcome: HttpMetricOutcome::Failed,
        status: None,
        server_timing: None,
    });
    apply_callback_status(
        entry, state, shared, wake, events, generation, &status, dirty,
    );
}
