//! Non-blocking HTTP worker and WebSocket dial helpers used by the foreground
//! [`super::runtime::NativeSyncDriver`] event loop.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;

use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_host::http_port::NativeHttpPort;
use tearleads_proto::engine::v1 as pb;

use super::events::{EpochEventSink, HttpMetricOutcome, NativePushEvent};
use super::proto::{build_http_request, extract_server_timing};
use super::runtime::{CompletedHttp, DriverShared};
use super::ws_state::DriverLoopState;

pub(crate) const MAX_CONCURRENT_HTTP_WORKERS: usize = 16;
const MAX_TOTAL_HTTP_THREADS: usize = 64;

/// RAII guard decrementing an active HTTP worker counter even if a thread panics.
pub(crate) struct WorkerCounterGuard(pub(crate) Arc<AtomicUsize>);

impl Drop for WorkerCounterGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Returns the pinned [`NativeHttpPort`] configured via `enable_native_sync`
/// (`apiOrigin`) or a successful `SyncInit`. Enforces the concurrent live HTTP
/// slot cap against non-cancelled `in_flight_http` entries so cancelling
/// stalled requests releases capacity immediately. Fails closed when origin is
/// unset so no request can synthesize a per-URL port.
fn acquire_http_port(
    shared: &Arc<Mutex<DriverShared>>,
    generation: u64,
    request_id: u64,
    cancel: &Arc<AtomicBool>,
) -> Option<Result<Arc<NativeHttpPort>, PortError>> {
    let mut guard = shared.lock().ok()?;
    if guard.shutdown || guard.generation != generation {
        return None;
    }
    let Some(port) = guard.http_port.clone() else {
        return Some(Err(PortError::InvalidInput(
            "Native sync HTTP origin is not configured; call SyncInit or pass apiOrigin."
                .to_owned(),
        )));
    };
    if guard.in_flight_http.len() >= MAX_CONCURRENT_HTTP_WORKERS {
        return Some(Err(PortError::Busy(
            "Native sync HTTP worker capacity reached.".to_owned(),
        )));
    }
    guard.in_flight_http.insert(request_id, Arc::clone(cancel));
    Some(Ok(port))
}

struct HttpDriverContext<'a> {
    shared: &'a Arc<Mutex<DriverShared>>,
    wake: &'a Arc<Condvar>,
    events: &'a EpochEventSink,
    generation: u64,
}

struct HttpWorkerLaunch {
    http_port: Arc<NativeHttpPort>,
    request: tearleads_client::ports::HttpRequest,
    max_bytes: usize,
    req_id: u64,
    method_label: &'static str,
    cancel: Arc<AtomicBool>,
}

struct ImmediateHttpError {
    request_id: u64,
    method: HttpMethod,
    method_label: &'static str,
    url: String,
    err: PortError,
}

fn parse_http_effect_or_fail(
    ctx: &HttpDriverContext<'_>,
    effect: &pb::SendHttpEffect,
    fallback_method: HttpMethod,
    fallback_label: &'static str,
) -> Option<(tearleads_client::ports::HttpRequest, usize, &'static str)> {
    match build_http_request(effect) {
        Ok(parts) => Some(parts),
        Err(msg) => {
            ctx.events.push(NativePushEvent::HttpMetricStart {
                request_id: effect.request_id,
                method: fallback_label.to_owned(),
                url: effect.url.clone(),
            });
            enqueue_immediate_http_error(
                ctx,
                ImmediateHttpError {
                    request_id: effect.request_id,
                    method: fallback_method,
                    method_label: fallback_label,
                    url: effect.url.clone(),
                    err: PortError::InvalidInput(msg),
                },
            );
            None
        }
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
    let ctx = HttpDriverContext {
        shared,
        wake,
        events,
        generation,
    };
    let Some((request, max_bytes, method_label)) =
        parse_http_effect_or_fail(&ctx, effect, HttpMethod::Get, "GET")
    else {
        return;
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
        Err(err) => {
            enqueue_immediate_http_error(
                &ctx,
                ImmediateHttpError {
                    request_id: effect.request_id,
                    method: request.method,
                    method_label,
                    url: request.url,
                    err,
                },
            );
            return;
        }
    };

    let active_counter = Arc::clone(&state.http_workers_active);
    if active_counter.fetch_add(1, Ordering::AcqRel) >= MAX_TOTAL_HTTP_THREADS {
        active_counter.fetch_sub(1, Ordering::AcqRel);
        if let Ok(mut guard) = shared.lock() {
            guard.in_flight_http.remove(&effect.request_id);
        }
        enqueue_immediate_http_error(
            &ctx,
            ImmediateHttpError {
                request_id: effect.request_id,
                method: request.method,
                method_label,
                url: request.url,
                err: PortError::Busy("Native sync HTTP thread pool capacity reached.".to_owned()),
            },
        );
        return;
    }

    launch_http_worker_thread(
        &active_counter,
        &ctx,
        HttpWorkerLaunch {
            http_port,
            request,
            max_bytes,
            req_id: effect.request_id,
            method_label,
            cancel,
        },
    );
}

struct HttpCompletionGuard {
    shared: Arc<Mutex<DriverShared>>,
    wake: Arc<Condvar>,
    events: EpochEventSink,
    generation: u64,
    request_id: u64,
    method: HttpMethod,
    method_label: &'static str,
    url: Option<String>,
    cancel: Arc<AtomicBool>,
    detached_revoke: bool,
}

impl HttpCompletionGuard {
    fn complete(mut self, result: Result<HttpResponse, PortError>) {
        self.deliver(result);
    }

    fn deliver(&mut self, result: Result<HttpResponse, PortError>) {
        let Some(url) = self.url.take() else {
            return;
        };
        if !self.detached_revoke && self.cancel.load(Ordering::Acquire) {
            emit_cancelled_metric(&self.events, self.request_id, self.method_label, url);
            return;
        }
        if let Ok(mut guard) = self.shared.lock() {
            if guard.shutdown || guard.generation != self.generation {
                drop(guard);
                if self.detached_revoke {
                    emit_detached_http_metric(
                        &self.events,
                        self.request_id,
                        self.method_label,
                        url,
                        &result,
                    );
                } else {
                    emit_cancelled_metric(&self.events, self.request_id, self.method_label, url);
                }
                return;
            }
            guard.completed_http.push_back(CompletedHttp {
                generation: self.generation,
                request_id: self.request_id,
                method: self.method,
                method_label: self.method_label,
                url,
                cancel: Arc::clone(&self.cancel),
                result,
            });
            self.wake.notify_all();
        }
    }
}

impl Drop for HttpCompletionGuard {
    fn drop(&mut self) {
        if self.url.is_some() {
            self.deliver(Err(PortError::Network(
                "Native sync HTTP worker thread panicked.".to_owned(),
            )));
        }
    }
}

fn emit_detached_http_metric(
    events: &EpochEventSink,
    request_id: u64,
    method_label: &str,
    url: String,
    result: &Result<HttpResponse, PortError>,
) {
    let (outcome, status, server_timing) = match result {
        Ok(resp) => (
            if (200..400).contains(&resp.status) {
                HttpMetricOutcome::Succeeded
            } else {
                HttpMetricOutcome::Failed
            },
            Some(resp.status),
            extract_server_timing(&resp.headers),
        ),
        Err(_) => (HttpMetricOutcome::Failed, None, None),
    };
    events.push(NativePushEvent::HttpMetricFinish {
        request_id,
        method: method_label.to_owned(),
        url,
        outcome,
        status,
        server_timing,
    });
}

/// Immediately spawns a `SyncLogout` session-revocation HTTP request before
/// `on_proto_call_completed` returns so an immediate `ClearSession`,
/// `SyncInit`, or handle close cannot cancel or drop `POST /auth/logout`.
pub(crate) fn spawn_logout_http_detached(
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &EpochEventSink,
    http_port: Option<Arc<NativeHttpPort>>,
    generation: u64,
    effect: &pb::SendHttpEffect,
) {
    let ctx = HttpDriverContext {
        shared,
        wake,
        events,
        generation,
    };
    let Some((request, max_bytes, method_label)) =
        parse_http_effect_or_fail(&ctx, effect, HttpMethod::Post, "POST")
    else {
        return;
    };
    events.push(NativePushEvent::HttpMetricStart {
        request_id: effect.request_id,
        method: method_label.to_owned(),
        url: request.url.clone(),
    });
    let Some(port) = http_port else {
        enqueue_immediate_http_error(
            &ctx,
            ImmediateHttpError {
                request_id: effect.request_id,
                method: request.method,
                method_label,
                url: request.url,
                err: PortError::InvalidInput(
                    "Native sync HTTP origin is not configured; call SyncInit or pass apiOrigin."
                        .to_owned(),
                ),
            },
        );
        return;
    };
    let req_id = effect.request_id;
    let url_fallback = request.url.clone();
    let method_fallback = request.method;
    let worker_shared = Arc::clone(shared);
    let worker_wake = Arc::clone(wake);
    let worker_events = events.clone();
    if let Err(err) = thread::Builder::new()
        .name(format!("tearleads-http-logout-{req_id}"))
        .spawn(move || {
            // Constructed inside the spawned thread so a failed `spawn()` never
            // triggers `HttpCompletionGuard::drop` alongside `enqueue_immediate_http_error`.
            let guard = HttpCompletionGuard {
                shared: worker_shared,
                wake: worker_wake,
                events: worker_events,
                generation,
                request_id: req_id,
                method: request.method,
                method_label,
                url: Some(request.url.clone()),
                cancel: Arc::new(AtomicBool::new(false)),
                detached_revoke: true,
            };
            let result = port.send_with_max_bytes(&request, max_bytes);
            guard.complete(result);
        })
    {
        enqueue_immediate_http_error(
            &ctx,
            ImmediateHttpError {
                request_id: req_id,
                method: method_fallback,
                method_label,
                url: url_fallback,
                err: PortError::Network(format!("Failed to spawn logout HTTP thread: {err}")),
            },
        );
    }
}

fn launch_http_worker_thread(
    active_counter: &Arc<AtomicUsize>,
    ctx: &HttpDriverContext<'_>,
    launch: HttpWorkerLaunch,
) {
    let HttpWorkerLaunch {
        http_port,
        request,
        max_bytes,
        req_id,
        method_label,
        cancel,
    } = launch;
    let url_fallback = request.url.clone();
    let method_fallback = request.method;
    let counter_guard = WorkerCounterGuard(Arc::clone(active_counter));
    let worker_shared = Arc::clone(ctx.shared);
    let worker_wake = Arc::clone(ctx.wake);
    let worker_events = ctx.events.clone();
    let generation = ctx.generation;
    let spawn_res = thread::Builder::new()
        .name(format!("tearleads-http-{req_id}"))
        .spawn(move || {
            // Declared before `counter` so `counter` drops first on unwind, and
            // constructed inside the thread so failed `spawn()` does not double-complete.
            let guard = HttpCompletionGuard {
                shared: worker_shared,
                wake: worker_wake,
                events: worker_events,
                generation,
                request_id: req_id,
                method: request.method,
                method_label,
                url: Some(request.url.clone()),
                cancel,
                detached_revoke: false,
            };
            let counter = counter_guard;
            let result = http_port.send_with_max_bytes(&request, max_bytes);
            drop(counter);
            guard.complete(result);
        });
    if let Err(err) = spawn_res {
        if let Ok(mut guard) = ctx.shared.lock() {
            guard.in_flight_http.remove(&req_id);
        }
        enqueue_immediate_http_error(
            ctx,
            ImmediateHttpError {
                request_id: req_id,
                method: method_fallback,
                method_label,
                url: url_fallback,
                err: PortError::Network(format!("Failed to spawn HTTP worker thread: {err}")),
            },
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

fn enqueue_immediate_http_error(ctx: &HttpDriverContext<'_>, failure: ImmediateHttpError) {
    let ImmediateHttpError {
        request_id,
        method,
        method_label,
        url,
        err,
    } = failure;
    let Ok(mut guard) = ctx.shared.lock() else {
        emit_cancelled_metric(ctx.events, request_id, method_label, url);
        return;
    };
    if guard.shutdown || guard.generation != ctx.generation {
        emit_cancelled_metric(ctx.events, request_id, method_label, url);
        return;
    }
    let cancel = Arc::new(AtomicBool::new(false));
    guard.in_flight_http.insert(request_id, Arc::clone(&cancel));
    guard.completed_http.push_back(CompletedHttp {
        generation: ctx.generation,
        request_id,
        method,
        method_label,
        url,
        cancel,
        result: Err(err),
    });
    ctx.wake.notify_all();
}
