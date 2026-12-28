//! Pure-Rust entrypoints over `NativeSyncDriver`'s ABI/JSON configuration,
//! background-sync request, and wire-envelope parsers for fuzzing and property
//! verification without exposing new C ABI symbols.

use tearleads_client::ports::HttpMethod;

use super::background::{BackgroundSyncRequest, parse_request};
use super::proto::{
    extract_and_strip_sync_status as strip_sync_status_inner,
    organizations_refused_for_payment as payment_refusals_inner,
    peek_rpc_method as peek_rpc_method_inner,
    validate_ws_url_for_origin as validate_ws_url_for_origin_inner,
};
use super::runtime::NativeSyncDriverConfig;

/// Non-secret summary of a validated `tearleads_native_engine_enable_native_sync`
/// JSON configuration object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedNativeSyncConfig {
    /// Whether the native sync driver is enabled.
    pub enabled: bool,
    /// Optional trimmed API origin string.
    pub api_origin: Option<String>,
    /// Clamped HTTP request timeout in milliseconds.
    pub http_timeout_ms: u64,
    /// Clamped WebSocket connect timeout in milliseconds.
    pub ws_connect_timeout_ms: u64,
}

/// Non-secret summary of a validated `tearleads_native_engine_run_background_sync`
/// JSON request object (tokens and credentials are wiped before returning).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedBackgroundSyncRequest {
    /// Bounded drain mode (`mode = "drain"`).
    Drain {
        /// Clamped run budget in milliseconds.
        budget_ms: u64,
        /// Whether to wake an offline driver temporarily.
        wake_if_offline: bool,
        /// Whether to request an initial crawl before draining.
        initial_crawl: bool,
    },
    /// Headless cold-start mode (`mode = "cold_start"`).
    ColdStart {
        /// Clamped run budget in milliseconds.
        budget_ms: u64,
        /// Trimmed API origin.
        api_origin: String,
        /// Trimmed app kind.
        app_kind: String,
        /// Trimmed user ID.
        user_id: String,
        /// Trimmed device ID.
        device_id: String,
        /// Issued-at timestamp in milliseconds.
        issued_at_ms: u64,
        /// Whether canonical base64 `credentialsProtoBase64` decoded cleanly.
        has_credentials_proto: bool,
        /// Whether initial crawl is enabled.
        initial_crawl: bool,
        /// Whether to wait for a realtime acknowledgment.
        wait_for_realtime_ack: bool,
    },
}

/// Parses and validates a raw `tearleads_native_engine_enable_native_sync`
/// UTF-8 JSON config payload.
///
/// # Errors
/// Returns a human-readable validation error when the JSON is malformed or
/// missing required fields.
pub fn parse_native_sync_config_json(raw: &[u8]) -> Result<ParsedNativeSyncConfig, String> {
    let cfg = NativeSyncDriverConfig::parse_json(raw)?;
    Ok(ParsedNativeSyncConfig {
        enabled: cfg.enabled,
        api_origin: cfg.api_origin,
        http_timeout_ms: u64::try_from(cfg.http_timeout.as_millis()).unwrap_or(u64::MAX),
        ws_connect_timeout_ms: u64::try_from(cfg.ws_connect_timeout.as_millis())
            .unwrap_or(u64::MAX),
    })
}

/// Parses and validates a raw `tearleads_native_engine_run_background_sync`
/// UTF-8 JSON request payload, zeroizing secret fields before returning.
///
/// # Errors
/// Returns a human-readable validation error when the JSON is malformed, uses
/// an unsupported mode, lacks required fields, or carries non-canonical base64.
pub fn parse_background_sync_request_json(
    raw: &[u8],
) -> Result<ParsedBackgroundSyncRequest, String> {
    match parse_request(raw)? {
        BackgroundSyncRequest::Drain {
            budget,
            wake_if_offline,
            initial_crawl,
        } => Ok(ParsedBackgroundSyncRequest::Drain {
            budget_ms: u64::try_from(budget.as_millis()).unwrap_or(u64::MAX),
            wake_if_offline,
            initial_crawl,
        }),
        BackgroundSyncRequest::ColdStart(params) => Ok(ParsedBackgroundSyncRequest::ColdStart {
            budget_ms: u64::try_from(params.budget.as_millis()).unwrap_or(u64::MAX),
            api_origin: params.api_origin,
            app_kind: params.app_kind,
            user_id: params.user_id,
            device_id: params.device_id,
            issued_at_ms: params.issued_at_ms,
            has_credentials_proto: params.credentials_proto.is_some(),
            initial_crawl: params.initial_crawl,
            wait_for_realtime_ack: params.wait_for_realtime_ack,
        }),
    }
}

/// Zero-copy scan for field 1 (`string method`) in a serialized `RpcRequest`.
#[must_use]
pub fn peek_rpc_method(bytes: &[u8]) -> Option<&str> {
    peek_rpc_method_inner(bytes)
}

/// Extracts `SyncStatus` from an `RpcResponse` carrying one and returns
/// `(extracted_effect_count, stripped_response_bytes)` with `effects` cleared.
#[must_use]
pub fn extract_and_strip_sync_status(
    method: &str,
    response_bytes: &[u8],
) -> Option<(usize, Vec<u8>)> {
    let (status, stripped) = strip_sync_status_inner(method, response_bytes)?;
    Some((status.effects.len(), stripped))
}

/// Detects organizations refused with HTTP 402 directly or inside a batched
/// `/documents/pulls/query` response body.
#[must_use]
pub fn organizations_refused_for_payment(status: u16, url: &str, body: &[u8]) -> Vec<String> {
    let method = if status == 200 {
        HttpMethod::Post
    } else {
        HttpMethod::Get
    };
    payment_refusals_inner(method, url, status, body)
}

/// Verifies `ws_url` matches the pinned `api_origin` (`http` -> `ws`,
/// `https` -> `wss`, exact host and effective port).
///
/// # Errors
/// Returns a descriptive error if either URL is invalid or their schemes or
/// authorities disagree.
pub fn validate_ws_url_for_origin(ws_url: &str, api_origin: &str) -> Result<(), String> {
    validate_ws_url_for_origin_inner(ws_url, api_origin)
}
