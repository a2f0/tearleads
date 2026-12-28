#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Bolero + libFuzzer harnesses for `tearleads-native`'s `NativeSyncDriver`
//! ABI/JSON config & background-sync request parsers, RPC method peeking,
//! `SyncStatus` effect stripping, HTTP 402 org detection, and WebSocket
//! origin pinning.

use std::collections::BTreeSet;

use tearleads_client::ports::HttpMethod;
use tearleads_native::sync_parsers::{
    ParsedBackgroundSyncRequest, extract_and_strip_sync_status, organizations_refused_for_payment,
    parse_background_sync_request_json, parse_native_sync_config_json, peek_rpc_method,
    validate_ws_url_for_origin,
};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

const SYNC_STATUS_METHODS: &[&str] = &[
    "tearleads.engine.v1.EngineSyncService/SyncStep",
    "tearleads.engine.v1.EngineSyncService/SyncInit",
    "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
    "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteContainerMutation",
    "tearleads.engine.v1.EngineContainerService/DeleteContainer",
    "tearleads.engine.v1.EngineContainerService/PurgeContainer",
    "tearleads.engine.v1.EngineContainerService/EmptyTrash",
    "tearleads.engine.v1.EngineDocumentService/PurgeDocument",
    "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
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

    for (method, status, url) in [
        (
            HttpMethod::Get,
            402_u16,
            "https://api.tearleads.test/v1/documents",
        ),
        (
            HttpMethod::Post,
            200_u16,
            "https://api.tearleads.test/v1/documents/pulls/query",
        ),
    ] {
        let orgs = organizations_refused_for_payment(method, status, url, bytes);
        let unique: BTreeSet<&str> = orgs.iter().map(String::as_str).collect();
        assert_eq!(unique.len(), orgs.len());
        assert!(orgs.iter().all(|org| !org.is_empty()));
    }
    assert!(
        organizations_refused_for_payment(
            HttpMethod::Get,
            200,
            "https://api.tearleads.test/v1/documents/pulls/query",
            bytes,
        )
        .is_empty(),
        "HTTP 200 GET must never be parsed as a batched POST pull-query payment refusal"
    );
}

#[test]
fn fuzz_native_sync_config_and_background_request_json() {
    bolero::check!()
        .for_each(|bytes: &[u8]| check_native_sync_config_and_background_request_json(bytes));
}

macro_rules! outcome_status_payload {
    ($resp:path, $variant:path, $status:expr) => {{
        $resp {
            outcome: Some($variant($status)),
        }
        .encode_to_vec()
    }};
}

fn structured_status_response(shape_sel: u8, effect_count: usize) -> (&'static str, Vec<u8>) {
    let status = pb::SyncStatus {
        authenticated: true,
        credentials_installed: true,
        tree_ready: true,
        root_listing_confirmed: true,
        effects: vec![pb::HostEffect::default(); effect_count],
        ..pb::SyncStatus::default()
    };
    let (method, payload) = match shape_sel % 5 {
        0 => (
            "tearleads.engine.v1.EngineSyncService/SyncStep",
            pb::SyncStepResponse {
                status: Some(status),
            }
            .encode_to_vec(),
        ),
        1 => (
            "tearleads.engine.v1.EngineContainerService/DeleteContainer",
            outcome_status_payload!(
                pb::DeleteContainerResponse,
                pb::delete_container_response::Outcome::RemoteSyncStatus,
                status
            ),
        ),
        2 => (
            "tearleads.engine.v1.EngineContainerService/PurgeContainer",
            outcome_status_payload!(
                pb::PurgeContainerResponse,
                pb::purge_container_response::Outcome::RemoteSyncStatus,
                status
            ),
        ),
        3 => (
            "tearleads.engine.v1.EngineContainerService/EmptyTrash",
            outcome_status_payload!(
                pb::EmptyTrashResponse,
                pb::empty_trash_response::Outcome::RemoteSyncStatus,
                status
            ),
        ),
        _ => (
            "tearleads.engine.v1.EngineDocumentService/PurgeDocument",
            outcome_status_payload!(
                pb::PurgeDocumentResponse,
                pb::purge_document_response::Outcome::RemoteSyncStatus,
                status
            ),
        ),
    };
    let envelope = RpcResponse {
        result: Some(rpc_response::Result::Payload(payload)),
    }
    .encode_to_vec();
    (method, envelope)
}

fn check_structured_ws_origin_pinning(use_https: bool, host_sel: u8, port_sel: u8) {
    let (host, allows_http) = match host_sel % 3 {
        0 => ("api.tearleads.test", false),
        1 => ("127.0.0.1", true),
        _ => ("sync.example.org", false),
    };
    let (api_scheme, ws_scheme, wrong_ws_scheme, default_port) = if use_https {
        ("https", "wss", "ws", 443_u16)
    } else {
        ("http", "ws", "wss", 80_u16)
    };
    let (api_port_suffix, ws_port_suffix) = match port_sel % 3 {
        0 => (String::new(), String::new()),
        1 => (String::new(), format!(":{default_port}")),
        _ => (":8443".to_owned(), ":8443".to_owned()),
    };
    let api_origin = format!("{api_scheme}://{host}{api_port_suffix}");
    let valid_ws = format!("{ws_scheme}://{host}{ws_port_suffix}/events?ticket=abc");
    if use_https || allows_http {
        assert!(validate_ws_url_for_origin(&valid_ws, &api_origin).is_ok());
    } else {
        assert!(
            validate_ws_url_for_origin(&valid_ws, &api_origin).is_err(),
            "non-loopback plaintext http/ws origin must be refused"
        );
    }

    let wrong_scheme_ws = format!("{wrong_ws_scheme}://{host}{ws_port_suffix}/events");
    assert!(validate_ws_url_for_origin(&wrong_scheme_ws, &api_origin).is_err());

    let wrong_host_ws = format!("{ws_scheme}://evil.example{ws_port_suffix}/events");
    assert!(validate_ws_url_for_origin(&wrong_host_ws, &api_origin).is_err());
}

macro_rules! decode_outcome_status {
    ($resp:path, $variant:path, $payload:expr) => {
        match <$resp>::decode($payload).unwrap().outcome.unwrap() {
            $variant(s) => s,
            other => panic!("unexpected stripped outcome: {other:?}"),
        }
    };
}

fn decode_stripped_status(shape_sel: u8, stripped_envelope: &[u8]) -> pb::SyncStatus {
    let env = RpcResponse::decode(stripped_envelope).expect("valid stripped RpcResponse");
    let Some(rpc_response::Result::Payload(ref payload)) = env.result else {
        panic!("expected payload in stripped RpcResponse");
    };
    let bytes = payload.as_slice();
    match shape_sel % 5 {
        0 => pb::SyncStepResponse::decode(bytes).unwrap().status.unwrap(),
        1 => decode_outcome_status!(
            pb::DeleteContainerResponse,
            pb::delete_container_response::Outcome::RemoteSyncStatus,
            bytes
        ),
        2 => decode_outcome_status!(
            pb::PurgeContainerResponse,
            pb::purge_container_response::Outcome::RemoteSyncStatus,
            bytes
        ),
        3 => decode_outcome_status!(
            pb::EmptyTrashResponse,
            pb::empty_trash_response::Outcome::RemoteSyncStatus,
            bytes
        ),
        _ => decode_outcome_status!(
            pb::PurgeDocumentResponse,
            pb::purge_document_response::Outcome::RemoteSyncStatus,
            bytes
        ),
    }
}

#[test]
fn fuzz_native_sync_wire_peek_strip_and_ws_origin() {
    bolero::check!()
        .with_type::<(u8, u8, Vec<u8>, String, String)>()
        .for_each(|(method_sel, flags, raw, ws_url, api_origin)| {
            let _ = peek_rpc_method(raw);
            if let Ok(decoded) = RpcRequest::decode(raw.as_slice()) {
                let reencoded = decoded.encode_to_vec();
                let expected = (!decoded.method.is_empty()).then_some(decoded.method.as_str());
                assert_eq!(peek_rpc_method(&reencoded), expected);
            }

            // Structured effect-stripping check across all 5 SyncStatus response shapes.
            let effect_count = usize::from(flags % 4) + 1;
            let (structured_method, structured_env) =
                structured_status_response(*method_sel, effect_count);
            let (extracted, stripped) =
                extract_and_strip_sync_status(structured_method, &structured_env)
                    .expect("structured SyncStatus envelope must extract");
            assert_eq!(extracted, effect_count);
            let kept = decode_stripped_status(*method_sel, &stripped);
            assert!(kept.authenticated);
            assert!(kept.credentials_installed);
            assert!(kept.tree_ready);
            assert!(kept.root_listing_confirmed);
            assert_eq!(kept.effects.len(), 0);
            let (remaining, _) = extract_and_strip_sync_status(structured_method, &stripped)
                .expect("stripped RpcResponse must remain decodable");
            assert_eq!(remaining, 0);
            assert!(
                extract_and_strip_sync_status(
                    "tearleads.engine.v1.EngineSystemService/ClearSession",
                    &structured_env,
                )
                .is_none()
            );

            // Arbitrary wire bytes into extract_and_strip_sync_status.
            let method = SYNC_STATUS_METHODS[usize::from(*method_sel) % SYNC_STATUS_METHODS.len()];
            if let Some((_, stripped_raw)) = extract_and_strip_sync_status(method, raw) {
                let (remaining_raw, _) = extract_and_strip_sync_status(method, &stripped_raw)
                    .expect("stripped RpcResponse must remain decodable");
                assert_eq!(remaining_raw, 0);
            }

            // Structured + arbitrary WebSocket origin pinning checks.
            check_structured_ws_origin_pinning((flags & 1) != 0, flags >> 1, flags >> 3);
            let _ = validate_ws_url_for_origin(ws_url, api_origin);
        });
}
