//! Sans-I/O Rust client engine for Tearleads.
//!
//! Holds the target-neutral I/O port traits ([`ports`]), Sans-I/O execution
//! effects ([`execution`]), and client-engine Protobuf RPC dispatchers.
//! Deliberately keeps zero WebAssembly, DOM, or UI dependencies.

/// Local `.tbu` v19 backup framing, SQLite DDL validation, and monotonic
/// security-anchor restore merge logic.
pub mod backup;
/// Target-neutral host-effect model.
pub mod execution;
mod handlers;
/// Local SQLite migration classification, database availability classification,
/// FTS5 hybrid search parsing, and projection normalization.
pub mod persistence;
/// Core I/O port traits (`StoragePort`, `HttpPort`, `WebSocketPort`,
/// `ClockPort`, `RngPort`, `BulkCryptoPort`).
pub mod ports;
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
/// State machines that the sync engine drives (Loro isolation, removed
/// attachment slots, reconnect refresh, and organization creation).
pub mod subsystems;
/// Sans-I/O sync coordination, pause/resume, attention, reconciliation, and
/// purge-replacement ID derivation.
pub mod sync;

use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse};
use thiserror::Error;

/// Protobuf RPC method prefix owned by `tearleads-client`.
pub const CLIENT_METHOD_PREFIX: &str = "tearleads.client.v1.";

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
    tearleads_proto::dispatch_encoded_rpc(request_bytes, dispatch_request)
}

#[cfg(test)]
mod test_rpc;
#[cfg(test)]
mod tests {
    use tearleads_proto::v1::ErrorCode;

    use crate::ports::{
        ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
        SqlQuery, SqlQueryResult, SqlValue, StoragePort, WebSocketFrame, WebSocketPort,
        WebSocketState,
    };
    use crate::test_rpc::call_rpc_err;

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
    }

    #[test]
    fn unknown_method_returns_structured_unimplemented_error() {
        let err = call_rpc_err("tearleads.client.v1.Missing/Nope", &());
        assert_eq!(err.code, i32::from(ErrorCode::Unimplemented));
    }
}
