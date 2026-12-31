//! Delivers completed foreground HTTP responses and errors back into the
//! engine while emitting HTTP metrics and `PaymentRequired` notifications.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_proto::engine::v1 as pb;

use super::events::{EpochEventSink, HttpMetricOutcome, NativePushEvent};
use super::http::emit_cancelled_metric;
use super::proto::{extract_server_timing, organizations_refused_for_payment};
use super::runtime::{CompletedHttp, DriverShared};
use super::worker::{
    CallbackDispatch, DriverCallbackContext, dispatch_engine_callback_checked,
    is_generation_current,
};
use crate::engine_entry::NativeEngineEntry;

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

struct HttpDeliveryMeta {
    request_id: u64,
    method: HttpMethod,
    method_label: &'static str,
    url: String,
}

pub(crate) fn handle_completed_http(
    entry: &Arc<NativeEngineEntry>,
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
    let ctx = DriverCallbackContext {
        entry,
        shared,
        wake,
        events,
        expected_generation: generation,
    };
    let meta = HttpDeliveryMeta {
        request_id,
        method,
        method_label,
        url,
    };
    match result {
        Ok(resp) => deliver_http_ok(&ctx, meta, &cancel, resp),
        Err(err) => deliver_http_err(&ctx, meta, &cancel, &err),
    }
}

fn deliver_http_ok(
    ctx: &DriverCallbackContext<'_>,
    meta: HttpDeliveryMeta,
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
    let payment_orgs =
        organizations_refused_for_payment(meta.method, &meta.url, status_code, &resp.body);
    let deliver_req = pb::SyncDeliverHttpResponseRequest {
        request_id: meta.request_id,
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
        ctx,
        Some(cancel.as_ref()),
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &deliver_req,
    );
    release_in_flight_http(ctx.shared, meta.request_id, cancel);
    match delivered {
        CallbackDispatch::Skipped => {
            emit_cancelled_metric(ctx.events, meta.request_id, meta.method_label, meta.url);
            return;
        }
        CallbackDispatch::RpcError => {
            ctx.events.push(NativePushEvent::HttpMetricFinish {
                request_id: meta.request_id,
                method: meta.method_label.to_owned(),
                url: meta.url,
                outcome: HttpMetricOutcome::Failed,
                status: Some(status_code),
                server_timing,
            });
            return;
        }
        CallbackDispatch::Delivered(_) => {}
    }
    if (200..400).contains(&status_code) {
        ctx.entry
            .http_completed_count
            .fetch_add(1, Ordering::AcqRel);
    }
    ctx.events.push(NativePushEvent::HttpMetricFinish {
        request_id: meta.request_id,
        method: meta.method_label.to_owned(),
        url: meta.url,
        outcome,
        status: Some(status_code),
        server_timing,
    });
    if is_generation_current(ctx.shared, ctx.expected_generation) {
        for org_id in payment_orgs {
            ctx.events.push(NativePushEvent::PaymentRequired {
                organization_id: org_id,
            });
        }
    }
}

fn deliver_http_err(
    ctx: &DriverCallbackContext<'_>,
    meta: HttpDeliveryMeta,
    cancel: &Arc<AtomicBool>,
    err: &PortError,
) {
    let response_rejected = matches!(err, PortError::Io(_));
    let deliver_req = pb::SyncDeliverHttpErrorRequest {
        request_id: meta.request_id,
        message: err.to_string(),
        response_rejected,
    };
    let delivered = dispatch_engine_callback_checked(
        ctx,
        Some(cancel.as_ref()),
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpError",
        &deliver_req,
    );
    release_in_flight_http(ctx.shared, meta.request_id, cancel);
    if matches!(delivered, CallbackDispatch::Skipped) {
        emit_cancelled_metric(ctx.events, meta.request_id, meta.method_label, meta.url);
        return;
    }
    ctx.events.push(NativePushEvent::HttpMetricFinish {
        request_id: meta.request_id,
        method: meta.method_label.to_owned(),
        url: meta.url,
        outcome: HttpMetricOutcome::Failed,
        status: None,
        server_timing: None,
    });
}
