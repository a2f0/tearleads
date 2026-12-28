#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Bolero + libFuzzer harnesses for `tearleads-native`'s `NativeSyncDriver`
//! ABI/JSON config & background-sync request parsers, RPC method peeking,
//! `SyncStatus` effect stripping, HTTP 402 org detection, and WebSocket
//! origin pinning.

use std::collections::BTreeSet;

use tearleads_native::sync_parsers::{
    ParsedBackgroundSyncRequest, extract_and_strip_sync_status, organizations_refused_for_payment,
    parse_background_sync_request_json, parse_native_sync_config_json, peek_rpc_method,
    validate_ws_url_for_origin,
};
use tearleads_proto::Message as _;
use tearleads_proto::v1::RpcRequest;

const SYNC_STATUS_METHODS: &[&str] = &[
    "tearleads.engine.v1.EngineSyncService/SyncStep",
    "tearleads.engine.v1.EngineSyncService/SyncInit",
    "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
    "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteContainerMutation",
    "tearleads.engine.v1.EngineContainerService/DeleteContainer",
    "tearleads.engine.v1.EngineContainerService/PurgeContainer",
    "tearleads.engine.v1.EngineContainerService/EmptyTrash",
    "tearleads.engine.v1.EngineDocumentService/PurgeDocument",
    "tearleads.engine.v1.EngineSystemService/ClearSession",
];

pub(crate) fn check_native_sync_config_and_background_request_json(bytes: &[u8]) {
    if let Ok(cfg) = parse_native_sync_config_json(bytes) {
        assert!((1_000..=120_000).contains(&cfg.http_timeout_ms));
        assert!((1_000..=120_000).contains(&cfg.ws_connect_timeout_ms));
        if let Some(origin) = cfg.api_origin.as_deref() {
            assert_ne!(origin, "");
            assert_eq!(origin, origin.trim());
        }
    }

    if let Ok(req) = parse_background_sync_request_json(bytes) {
        match req {
            ParsedBackgroundSyncRequest::Drain { budget_ms, .. } => {
                assert!((500..=600_000).contains(&budget_ms));
            }
            ParsedBackgroundSyncRequest::ColdStart {
                budget_ms,
                api_origin,
                app_kind,
                user_id,
                device_id,
                ..
            } => {
                assert!((500..=600_000).contains(&budget_ms));
                for field in [&api_origin, &app_kind, &user_id, &device_id] {
                    assert_ne!(field.as_str(), "");
                    assert_eq!(field.as_str(), field.trim());
                }
            }
        }
    }

    for (status, url) in [
        (402_u16, "https://api.tearleads.test/v1/documents"),
        (
            200_u16,
            "https://api.tearleads.test/v1/documents/pulls/query",
        ),
    ] {
        let orgs = organizations_refused_for_payment(status, url, bytes);
        let unique: BTreeSet<&str> = orgs.iter().map(String::as_str).collect();
        assert_eq!(unique.len(), orgs.len());
        assert!(orgs.iter().all(|org| !org.is_empty()));
    }
}

#[test]
fn fuzz_native_sync_config_and_background_request_json() {
    bolero::check!()
        .for_each(|bytes: &[u8]| check_native_sync_config_and_background_request_json(bytes));
}

#[test]
fn fuzz_native_sync_wire_peek_strip_and_ws_origin() {
    bolero::check!()
        .with_type::<(u8, Vec<u8>, String, String)>()
        .for_each(|(method_sel, raw, ws_url, api_origin)| {
            // `peek_rpc_method` must never panic on arbitrary bytes and must
            // agree with prost on canonical re-encoded `RpcRequest` envelopes.
            let _ = peek_rpc_method(raw);
            if let Ok(decoded) = RpcRequest::decode(raw.as_slice()) {
                let reencoded = decoded.encode_to_vec();
                let expected = (!decoded.method.is_empty()).then_some(decoded.method.as_str());
                assert_eq!(peek_rpc_method(&reencoded), expected);
            }

            // `extract_and_strip_sync_status` must be idempotent: re-extracting
            // from stripped wire bytes always yields zero remaining effects.
            let method = SYNC_STATUS_METHODS[usize::from(*method_sel) % SYNC_STATUS_METHODS.len()];
            if let Some((_, stripped)) = extract_and_strip_sync_status(method, raw) {
                let (remaining_effects, _) = extract_and_strip_sync_status(method, &stripped)
                    .expect("stripped RpcResponse must remain decodable");
                assert_eq!(
                    remaining_effects, 0,
                    "stripped SyncStatus must retain zero host effects"
                );
            }

            // `validate_ws_url_for_origin` must enforce matching scheme polarity
            // (`http` <-> `ws`, `https` <-> `wss`) and never accept scheme swaps.
            if validate_ws_url_for_origin(ws_url, api_origin).is_ok() {
                let lower_ws = ws_url.trim().to_ascii_lowercase();
                let lower_api = api_origin.trim().to_ascii_lowercase();
                if lower_api.starts_with("https://") {
                    assert!(lower_ws.starts_with("wss://"));
                    let downgraded = format!("ws://{}", &ws_url.trim()[6..]);
                    assert!(validate_ws_url_for_origin(&downgraded, api_origin).is_err());
                } else {
                    assert!(lower_api.starts_with("http://"));
                    assert!(lower_ws.starts_with("ws://"));
                    let upgraded = format!("wss://{}", &ws_url.trim()[5..]);
                    assert!(validate_ws_url_for_origin(&upgraded, api_origin).is_err());
                }
            }
        });
}
