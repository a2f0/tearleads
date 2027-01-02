//! When a `202 principal_history_preparation_pending` answer is asked for again.

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpResponse};

use crate::sync::transport::error::{parse_json_response_body, parse_retry_after_ms};

/// The first pause after a `202`, unless the server asks for a longer one.
pub(in crate::sync) const MIN_PREPARATION_PAUSE_MS: u64 = 250;
const MAX_PREPARATION_RETRY_AFTER_MS: u64 = 60_000;

/// Whether `response` asks to try the same request again, because the server is
/// still preparing a principal's history and has committed nothing.
#[must_use]
pub fn is_preparation_pending(response: &HttpResponse) -> bool {
    response.status == 202
        && parse_json_response_body(response).is_ok_and(|body| is_prep_pending(&body))
}

pub(in crate::sync) fn is_prep_pending(parsed: &Value) -> bool {
    parsed.get("code").and_then(Value::as_str) == Some("principal_history_preparation_pending")
        && parsed.get("committed").and_then(Value::as_bool) == Some(false)
}

pub(in crate::sync) fn prep_retry_delay_ms(headers: &[HttpHeader], attempt: u32) -> u64 {
    parse_retry_after_ms(headers).map_or_else(
        || {
            let shift = (attempt - 1).min(5);
            MIN_PREPARATION_PAUSE_MS
                .saturating_mul(1_u64 << shift)
                .min(5_000)
        },
        |ms| ms.min(MAX_PREPARATION_RETRY_AFTER_MS),
    )
}
