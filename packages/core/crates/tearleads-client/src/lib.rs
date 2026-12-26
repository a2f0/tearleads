//! Sans-I/O Rust client engine for Tearleads.
//!
//! Holds the target-neutral I/O port traits ([`ports`]), Sans-I/O execution
//! effects ([`execution`]), host capability evaluation ([`capabilities`]), and
//! client-engine Protobuf RPC dispatchers. Deliberately keeps zero WebAssembly,
//! DOM, or UI dependencies.

/// Local `.tbu` v19 backup framing, SQLite DDL validation, and monotonic
/// security-anchor restore merge logic.
pub mod backup;
/// Host capability matrix validation and execution profile resolution.
pub mod capabilities;
/// Target-neutral Sans-I/O step and host-effect model.
pub mod execution;
mod handlers;
/// Local SQLite migration classification, database availability classification,
/// FTS5 hybrid search parsing & snippets, and projection normalization.
pub mod persistence;
/// Core I/O port traits (`StoragePort`, `HttpPort`, `WebSocketPort`,
/// `ClockPort`, `RngPort`, `BulkCryptoPort`, `HostCapabilityPort`,
/// `WrappingKeyPort`, `KeyringManifestStorePort`).
pub mod ports;
mod ports_keyring;
/// All 26 Tearleads document projectors, validators, search/calendar
/// extractors, and `contact_projection` row derivation.
pub mod projectors;
/// Typed synchronous SQLite repositories (security checkpoints, identity pins,
/// organization founders & grant retirements, containers, watermarks, intents,
/// notices, documents, history, attachments, FTS5 search, calendar, and
/// security incidents) over [`ports::StoragePort`].
pub mod repos;
/// Canonical local SQLite schema catalog, append-only v1–v25 migrations, and
/// transactional table ensure helpers over [`ports::StoragePort`].
pub mod schema;
/// Sans-I/O co-located storage session step driver shared by browser
/// Dedicated Workers and native `StoragePort` hosts.
pub mod storage;
/// Stateful client subsystem machines (Loro, attachments, container hydration,
/// principals, orgs, sessions, and keyring scopes).
pub mod subsystems;
/// Sans-I/O sync coordination, pause/resume, attention, reconciliation, and
/// purge-replacement ID derivation.
pub mod sync;

use tearleads_proto::Message;
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse};
use thiserror::Error;

/// Semantic version of `tearleads-client`.
pub const CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Protobuf RPC method prefix owned by `tearleads-client`.
pub const CLIENT_METHOD_PREFIX: &str = "tearleads.client.v1.";

/// Version of the client-engine port/effect ABI.
pub const CLIENT_ENGINE_ABI_VERSION: u32 = 1;

/// Domain and RPC errors produced by `tearleads-client`.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ClientError {
    /// Failed to decode a Protobuf payload.
    #[error("failed to decode request: {0}")]
    Decode(String),
    /// Request failed domain validation.
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    /// Unknown RPC method under `tearleads.client.v1`.
    #[error("unimplemented method: {0}")]
    Unimplemented(String),
}

impl ClientError {
    const fn code(&self) -> ErrorCode {
        match self {
            Self::Decode(_) => ErrorCode::DecodeError,
            Self::InvalidArgument(_) => ErrorCode::InvalidArgument,
            Self::Unimplemented(_) => ErrorCode::Unimplemented,
        }
    }
}

/// Dispatches a decoded `tearleads.client.v1.*` [`RpcRequest`].
#[must_use]
pub fn dispatch_request(request: &RpcRequest) -> RpcResponse {
    tearleads_proto::encode_rpc_result(
        handlers::route_rpc(&request.method, &request.payload),
        ClientError::code,
    )
}

/// Dispatches only the browser/renderer page-helper subset of
/// `tearleads.client.v1.*`.
#[must_use]
pub fn dispatch_page_request(request: &RpcRequest) -> RpcResponse {
    tearleads_proto::encode_rpc_result(
        handlers::route_page_rpc(&request.method, &request.payload),
        ClientError::code,
    )
}

/// Decodes and dispatches an encoded `tearleads.client.v1.*` [`RpcRequest`].
#[must_use]
pub fn dispatch_bytes(request_bytes: &[u8]) -> Vec<u8> {
    let response = match RpcRequest::decode(request_bytes) {
        Ok(request) => dispatch_request(&request),
        Err(err) => tearleads_proto::encode_rpc_result(
            Err(ClientError::Decode(err.to_string())),
            ClientError::code,
        ),
    };
    response.encode_to_vec()
}

#[cfg(test)]
mod tests {
    use tearleads_proto::client::v1::{
        BulkCryptoBackend as ProtoBulkCryptoBackend, EvaluateCapabilitiesRequest,
        EvaluateCapabilitiesResponse, GetEngineInfoRequest, GetEngineInfoResponse,
        HostCapabilityMatrix, KeyMaterialStorage as ProtoKeyMaterialStorage,
        StorageBackend as ProtoStorageBackend, TargetPlatform as ProtoTargetPlatform,
    };
    use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};

    use super::*;
    use crate::execution::{EngineStep, HostEffect};
    use crate::ports::{
        ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
        SaveFileRequest, SqlQuery, SqlQueryResult, SqlValue, StoragePort, WebSocketFrame,
        WebSocketPort, WebSocketState,
    };

    fn call_rpc<Req: Message, Resp: Message + Default>(method: &str, request: &Req) -> Resp {
        let envelope = RpcRequest {
            method: method.to_owned(),
            payload: request.encode_to_vec(),
        };
        let bytes = dispatch_bytes(&envelope.encode_to_vec());
        let response = RpcResponse::decode(bytes.as_slice()).unwrap();
        match &response.result {
            Some(rpc_response::Result::Payload(payload)) => {
                Resp::decode(payload.as_slice()).unwrap()
            }
            other => panic!("expected payload response, got {other:?}"),
        }
    }

    struct MemoryStorage {
        executed: Vec<SqlQuery>,
        fail_on_sql: Option<&'static str>,
    }

    impl StoragePort for MemoryStorage {
        fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
            self.executed.push(query.clone());
            if self.fail_on_sql == Some(query.sql.as_str()) {
                return Err(PortError::Busy("SQLITE_BUSY".to_owned()));
            }
            Ok(SqlQueryResult::default())
        }
    }

    struct FixedClock(u64);

    impl ClockPort for FixedClock {
        fn now_ms(&self) -> u64 {
            self.0
        }
    }

    struct EchoHttp;

    impl HttpPort for EchoHttp {
        fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
            Ok(HttpResponse {
                status: 200,
                headers: request.headers.clone(),
                body: request.body.clone(),
            })
        }
    }

    struct LoopbackWs {
        state: WebSocketState,
        sent: Vec<WebSocketFrame>,
    }

    impl WebSocketPort for LoopbackWs {
        fn state(&self) -> WebSocketState {
            self.state
        }

        fn connect(&mut self, _url: &str) -> Result<(), PortError> {
            self.state = WebSocketState::Open;
            Ok(())
        }

        fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError> {
            if self.state != WebSocketState::Open {
                return Err(PortError::Unavailable("socket closed".to_owned()));
            }
            self.sent.push(frame);
            Ok(())
        }

        fn close(&mut self, _code: Option<u16>, _reason: Option<&str>) {
            self.state = WebSocketState::Closed;
        }
    }

    #[test]
    fn get_engine_info_reports_versions_and_all_ports() {
        let info: GetEngineInfoResponse = call_rpc(
            "tearleads.client.v1.ClientEngineService/GetEngineInfo",
            &GetEngineInfoRequest {},
        );
        assert_eq!(info.client_version, CLIENT_VERSION);
        assert_eq!(info.core_version, tearleads_core::CORE_VERSION);
        assert_eq!(info.engine_abi_version, CLIENT_ENGINE_ABI_VERSION);
        assert_eq!(info.supported_ports.len(), 9);
        assert!(info.supported_ports.contains(&"StoragePort".to_owned()));
        assert!(info.supported_ports.contains(&"BulkCryptoPort".to_owned()));
        assert!(
            info.supported_ports
                .contains(&"HostCapabilityPort".to_owned())
        );
        assert!(info.supported_ports.contains(&"WrappingKeyPort".to_owned()));
        assert!(
            info.supported_ports
                .contains(&"KeyringManifestStorePort".to_owned())
        );
    }

    #[test]
    fn evaluate_capabilities_distinguishes_web_webview_and_native_hosts() {
        let web: EvaluateCapabilitiesResponse = call_rpc(
            "tearleads.client.v1.ClientEngineService/EvaluateCapabilities",
            &EvaluateCapabilitiesRequest {
                capabilities: Some(HostCapabilityMatrix {
                    target_platform: ProtoTargetPlatform::Web.into(),
                    storage_backend: ProtoStorageBackend::Unspecified.into(),
                    bulk_crypto_backend: ProtoBulkCryptoBackend::Unspecified.into(),
                    key_material_storage: ProtoKeyMaterialStorage::NonExtractableCryptoKey.into(),
                    reuse_database_worker: false,
                    persistent_storage: false,
                    file_saver: true,
                    file_viewer: false,
                    password_keychain: true,
                    scanner: false,
                    purchases: false,
                    direct_checkout: true,
                    printing_enabled: true,
                    native_cache_clear: false,
                }),
            },
        );
        assert!(web.valid);
        assert_eq!(
            web.resolved_storage_backend,
            i32::from(ProtoStorageBackend::OpfsWorker)
        );
        assert_eq!(
            web.resolved_bulk_crypto_backend,
            i32::from(ProtoBulkCryptoBackend::WebCrypto)
        );
        assert!(web.requires_web_crypto_bulk_aead);
        assert!(!web.supports_native_direct_io);
        assert_eq!(web.warnings.len(), 0);

        let native: EvaluateCapabilitiesResponse = call_rpc(
            "tearleads.client.v1.ClientEngineService/EvaluateCapabilities",
            &EvaluateCapabilitiesRequest {
                capabilities: Some(HostCapabilityMatrix {
                    target_platform: ProtoTargetPlatform::Native.into(),
                    storage_backend: ProtoStorageBackend::NativeSqlite.into(),
                    bulk_crypto_backend: ProtoBulkCryptoBackend::NativeRust.into(),
                    key_material_storage: ProtoKeyMaterialStorage::NativeKeychain.into(),
                    reuse_database_worker: false,
                    persistent_storage: true,
                    file_saver: true,
                    file_viewer: true,
                    password_keychain: true,
                    scanner: true,
                    purchases: true,
                    direct_checkout: false,
                    printing_enabled: false,
                    native_cache_clear: true,
                }),
            },
        );
        assert!(native.valid);
        assert!(!native.requires_web_crypto_bulk_aead);
        assert!(native.supports_native_direct_io);
        assert_eq!(native.warnings.len(), 0);

        let invalid_web: EvaluateCapabilitiesResponse = call_rpc(
            "tearleads.client.v1.ClientEngineService/EvaluateCapabilities",
            &EvaluateCapabilitiesRequest {
                capabilities: Some(HostCapabilityMatrix {
                    target_platform: ProtoTargetPlatform::Web.into(),
                    storage_backend: ProtoStorageBackend::NativeSqlite.into(),
                    bulk_crypto_backend: ProtoBulkCryptoBackend::NativeRust.into(),
                    key_material_storage: ProtoKeyMaterialStorage::NativeKeychain.into(),
                    ..HostCapabilityMatrix::default()
                }),
            },
        );
        assert!(!invalid_web.valid);
        assert_eq!(
            invalid_web.resolved_bulk_crypto_backend,
            i32::from(ProtoBulkCryptoBackend::WebCrypto)
        );
        assert!(invalid_web.requires_web_crypto_bulk_aead);
        assert_eq!(invalid_web.warnings.len(), 3);
    }

    #[test]
    fn evaluate_capabilities_checks_webview_key_material_storage() {
        // Capacitor with unspecified key material defaults to RawBytes (no warning
        // when reuse_database_worker=true); explicitly requesting NonExtractableCryptoKey
        // warns about WKWebView structured-clone compatibility.
        let capacitor_default: EvaluateCapabilitiesResponse = call_rpc(
            "tearleads.client.v1.ClientEngineService/EvaluateCapabilities",
            &EvaluateCapabilitiesRequest {
                capabilities: Some(HostCapabilityMatrix {
                    target_platform: ProtoTargetPlatform::Capacitor.into(),
                    reuse_database_worker: true,
                    ..HostCapabilityMatrix::default()
                }),
            },
        );
        assert!(capacitor_default.valid);
        assert_eq!(capacitor_default.warnings.len(), 0);

        let capacitor_crypto_key: EvaluateCapabilitiesResponse = call_rpc(
            "tearleads.client.v1.ClientEngineService/EvaluateCapabilities",
            &EvaluateCapabilitiesRequest {
                capabilities: Some(HostCapabilityMatrix {
                    target_platform: ProtoTargetPlatform::Capacitor.into(),
                    key_material_storage: ProtoKeyMaterialStorage::NonExtractableCryptoKey.into(),
                    reuse_database_worker: true,
                    ..HostCapabilityMatrix::default()
                }),
            },
        );
        assert!(capacitor_crypto_key.valid);
        assert_eq!(capacitor_crypto_key.warnings.len(), 1);
        assert!(capacitor_crypto_key.warnings[0].contains("WKWebView"));
    }

    #[test]
    fn ports_and_sans_io_effects_compose_deterministically() {
        let mut storage = MemoryStorage {
            executed: Vec::new(),
            fail_on_sql: None,
        };
        let query = SqlQuery {
            sql: "SELECT ?".to_owned(),
            bindings: vec![SqlValue::Integer(42)],
        };
        let batch = storage.exec_batch(std::slice::from_ref(&query)).unwrap();
        assert_eq!(batch.len(), 1);
        let sqls: Vec<&str> = storage.executed.iter().map(|q| q.sql.as_str()).collect();
        assert_eq!(sqls, vec!["BEGIN", "SELECT ?", "COMMIT"]);

        let mut failing_storage = MemoryStorage {
            executed: Vec::new(),
            fail_on_sql: Some("FAIL"),
        };
        let err = failing_storage
            .exec_batch(&[
                query.clone(),
                SqlQuery {
                    sql: "FAIL".to_owned(),
                    bindings: Vec::new(),
                },
            ])
            .unwrap_err();
        assert_eq!(err, PortError::Busy("SQLITE_BUSY".to_owned()));
        let failed_sqls: Vec<&str> = failing_storage
            .executed
            .iter()
            .map(|q| q.sql.as_str())
            .collect();
        assert_eq!(failed_sqls, vec!["BEGIN", "SELECT ?", "FAIL", "ROLLBACK"]);

        let clock = FixedClock(1_700_000_000_000);
        assert_eq!(clock.now_ms(), 1_700_000_000_000);

        let mut http = EchoHttp;
        let req = HttpRequest {
            method: HttpMethod::Post,
            url: "/v1/sync".to_owned(),
            headers: vec![HttpHeader {
                name: "x-test".to_owned(),
                value: "1".to_owned(),
            }],
            body: vec![1, 2, 3],
        };
        assert_eq!(http.send(&req).unwrap().body, vec![1, 2, 3]);

        let mut ws = LoopbackWs {
            state: WebSocketState::Closed,
            sent: Vec::new(),
        };
        assert!(ws.send(WebSocketFrame::Text("hi".to_owned())).is_err());
        ws.connect("wss://example.invalid/events").unwrap();
        ws.send(WebSocketFrame::Text("hi".to_owned())).unwrap();
        assert_eq!(ws.sent.len(), 1);
        ws.close(Some(1000), Some("done"));
        assert_eq!(ws.state(), WebSocketState::Closed);

        let pure = EngineStep::pure("ready");
        assert!(pure.is_pure());

        let step = EngineStep::with_effects(
            "saving",
            vec![HostEffect::SaveFile {
                request_id: 7,
                request: SaveFileRequest {
                    file_name: "backup.tbu".to_owned(),
                    mime_type: "application/octet-stream".to_owned(),
                    bytes: vec![9],
                },
            }],
        );
        assert!(!step.is_pure());
        assert_eq!(step.effects.len(), 1);
    }

    #[test]
    fn unknown_method_returns_structured_unimplemented_error() {
        let envelope = RpcRequest {
            method: "tearleads.client.v1.Missing/Nope".to_owned(),
            payload: Vec::new(),
        };
        let bytes = dispatch_bytes(&envelope.encode_to_vec());
        let response = RpcResponse::decode(bytes.as_slice()).unwrap();
        match &response.result {
            Some(rpc_response::Result::Error(err)) => {
                assert_eq!(err.code, i32::from(ErrorCode::Unimplemented));
            }
            other => panic!("expected unimplemented error, got {other:?}"),
        }
    }
}
