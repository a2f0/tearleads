//! Read commands on a host whose SQLite locks per statement: one transaction
//! around each command, the same answers, and no transaction left open.

use std::cell::{Cell, RefCell};

use tearleads_client::ports::{PortError, SqlQuery, StoragePort as _};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::{
    GetContainerRequest, ListDocumentsRequest, MigrateSchemaRequest, ReadDocumentRequest,
    SaveDocumentRequest, SearchDocumentsRequest, UpsertContainerRequest,
};
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::dispatch_engine_proto_with_state;
use crate::session_state::WasmEngineState;
use crate::sql_codec_host::{decode_sql_request, encode_sql_error_response};
use crate::test_host::NativeCallbackHost;

type TestRes<T = ()> = Result<T, Box<dyn std::error::Error>>;

const CONTAINERS: &str = "tearleads.engine.v1.EngineContainerService";
const DOCUMENTS: &str = "tearleads.engine.v1.EngineDocumentService";
const QUERIES: &str = "tearleads.engine.v1.EngineQueryService";

/// A host that records each statement, can fail one, and says whether its
/// SQLite locks per statement.
struct RecordingHost {
    inner: NativeCallbackHost,
    locks_per_statement: Cell<bool>,
    statements: RefCell<Vec<String>>,
    fail_matching: Cell<Option<&'static str>>,
}

impl EngineHostCallbacks for RecordingHost {
    fn sql_exec(&self, request: &[u8]) -> Vec<u8> {
        if let Ok(query) = decode_sql_request(request) {
            let failing = self
                .fail_matching
                .get()
                .is_some_and(|needle| query.sql.contains(needle));
            self.statements.borrow_mut().push(query.sql);
            if failing {
                return encode_sql_error_response(&PortError::Io("injected sql fault".to_owned()));
            }
        }
        self.inner.sql_exec(request)
    }

    fn blob_op(&self, request: &[u8]) -> Vec<u8> {
        self.inner.blob_op(request)
    }

    fn now_ms(&self) -> u64 {
        self.inner.now_ms()
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        self.inner.fill_random(dst)
    }

    fn locks_per_statement(&self) -> bool {
        self.locks_per_statement.get()
    }
}

struct Harness {
    host: RecordingHost,
    state: WasmEngineState,
}

impl Harness {
    /// A migrated database holding one container and three notes.
    fn seeded() -> TestRes<Self> {
        let mut h = Self {
            host: RecordingHost {
                inner: NativeCallbackHost::open_memory()?,
                locks_per_statement: Cell::new(false),
                statements: RefCell::new(Vec::new()),
                fail_matching: Cell::new(None),
            },
            state: WasmEngineState::new(),
        };
        h.ok(
            "tearleads.engine.v1.EngineSystemService/MigrateSchema",
            &MigrateSchemaRequest {},
        )?;
        h.ok(
            &format!("{CONTAINERS}/UpsertContainer"),
            &UpsertContainerRequest {
                id: "ctr-1".to_owned(),
                organization_id: "org-1".to_owned(),
                display_name: Some("Folder".to_owned()),
                ..Default::default()
            },
        )?;
        for index in 0..3 {
            h.save_note(&format!("doc-{index}"), &format!("Body {index} alphatoken"))?;
        }
        Ok(h)
    }

    fn call<Req: tearleads_proto::Message>(&mut self, method: &str, request: &Req) -> RpcResponse {
        let envelope = RpcRequest {
            method: method.to_owned(),
            payload: request.encode_to_vec(),
        };
        let bytes = dispatch_engine_proto_with_state(
            &self.host,
            &mut self.state,
            &envelope.encode_to_vec(),
        );
        RpcResponse::decode(bytes.as_slice()).unwrap_or_default()
    }

    /// Runs a command that must succeed and returns its encoded response.
    fn ok<Req: tearleads_proto::Message>(
        &mut self,
        method: &str,
        request: &Req,
    ) -> TestRes<Vec<u8>> {
        match &self.call(method, request).result {
            Some(rpc_response::Result::Payload(bytes)) => Ok(bytes.clone()),
            other => Err(format!("{method} failed: {other:?}").into()),
        }
    }

    fn save_note(&mut self, local_id: &str, text: &str) -> TestRes {
        let mut request = SaveDocumentRequest::default();
        local_id.clone_into(&mut request.local_id);
        request.container_id = Some("ctr-1".to_owned());
        request.organization_id = Some("org-1".to_owned());
        request.document_kind = Some("note".to_owned());
        request.text = Some(text.to_owned());
        "seed".clone_into(&mut request.runtime_peer_seed);
        self.ok(&format!("{DOCUMENTS}/SaveDocument"), &request)
            .map(|_| ())
    }

    /// Runs one statement on the connection, behind the engine's back.
    fn exec_direct(&self, sql: &str) -> Result<(), PortError> {
        self.host
            .inner
            .db
            .borrow_mut()
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: Vec::new(),
            })
            .map(|_| ())
    }

    /// Whether the connection is inside a transaction: `BEGIN` fails in one.
    fn transaction_is_open(&self) -> bool {
        if self.exec_direct("BEGIN").is_err() {
            return true;
        }
        let _ = self.exec_direct("ROLLBACK");
        false
    }

    fn take_statements(&self) -> Vec<String> {
        std::mem::take(&mut *self.host.statements.borrow_mut())
    }

    /// The four read commands, each as (name, encoded response or error).
    fn run_reads(&mut self) -> Vec<(&'static str, RpcResponse, Vec<String>)> {
        let mut out = Vec::new();
        let _ = self.take_statements();
        let get = self.call(
            &format!("{CONTAINERS}/GetContainer"),
            &GetContainerRequest {
                id: "ctr-1".to_owned(),
            },
        );
        out.push(("getContainer", get, self.take_statements()));
        let list = self.call(
            &format!("{DOCUMENTS}/ListDocuments"),
            &ListDocumentsRequest {
                container_id: "ctr-1".to_owned(),
            },
        );
        out.push(("listDocuments", list, self.take_statements()));
        let mut search_request = SearchDocumentsRequest::default();
        "alphatoken".clone_into(&mut search_request.query);
        search_request.limit = Some(25);
        let search = self.call(&format!("{QUERIES}/SearchDocuments"), &search_request);
        out.push(("searchDocuments", search, self.take_statements()));
        let read = self.call(
            &format!("{DOCUMENTS}/ReadDocument"),
            &ReadDocumentRequest {
                local_id: "doc-1".to_owned(),
            },
        );
        out.push(("readDocument", read, self.take_statements()));
        out
    }
}

fn is_payload(response: &RpcResponse) -> bool {
    matches!(response.result, Some(rpc_response::Result::Payload(_)))
}

#[test]
fn each_read_command_is_one_transaction_with_the_same_answer() -> TestRes {
    let mut h = Harness::seeded()?;
    let plain = h.run_reads();
    h.host.locks_per_statement.set(true);
    let grouped = h.run_reads();

    for ((name, plain_response, plain_sql), (_, grouped_response, grouped_sql)) in
        plain.iter().zip(&grouped)
    {
        assert!(
            is_payload(plain_response),
            "{name} failed: {plain_response:?}"
        );
        assert_eq!(plain_response, grouped_response, "{name} answer changed");
        assert!(plain_sql.len() >= 3, "{name} ran {plain_sql:?}");
        assert!(
            plain_sql
                .iter()
                .all(|sql| sql.trim_start().starts_with("SELECT")),
            "{name} is not read-only: {plain_sql:?}"
        );
        let mut expected = vec!["BEGIN".to_owned()];
        expected.extend(plain_sql.iter().cloned());
        expected.push("COMMIT".to_owned());
        assert_eq!(grouped_sql, &expected, "{name} statements");
    }
    assert!(!h.transaction_is_open());
    Ok(())
}

#[test]
fn a_failed_statement_or_commit_still_ends_the_transaction() -> TestRes {
    let mut h = Harness::seeded()?;
    h.host.locks_per_statement.set(true);

    // A statement in the middle of a command fails.
    for needle in ["document_history_updates", "document_avatar_projection"] {
        h.host.fail_matching.set(Some(needle));
        let mut failed = 0;
        for (name, response, sql) in h.run_reads() {
            if is_payload(&response) {
                continue;
            }
            failed += 1;
            assert_eq!(sql.first().map(String::as_str), Some("BEGIN"), "{name}");
            assert_eq!(sql.last().map(String::as_str), Some("COMMIT"), "{name}");
        }
        assert!(failed >= 2, "{needle} failed {failed} commands");
        h.host.fail_matching.set(None);
        assert!(!h.transaction_is_open(), "after failing {needle}");
    }

    // COMMIT itself fails: the transaction is rolled back, the answer stands.
    h.host.fail_matching.set(Some("COMMIT"));
    for (name, response, sql) in h.run_reads() {
        assert!(is_payload(&response), "{name} failed: {response:?}");
        let tail: Vec<&str> = sql.iter().rev().take(2).map(String::as_str).collect();
        assert_eq!(tail, ["ROLLBACK", "COMMIT"], "{name}");
    }
    h.host.fail_matching.set(None);
    assert!(!h.transaction_is_open());

    // A write after the reads is committed on its own.
    h.save_note("doc-after", "Saved after grouped reads")?;
    assert!(!h.transaction_is_open());
    Ok(())
}

#[test]
fn a_command_inside_an_open_transaction_leaves_it_open() -> TestRes {
    let mut h = Harness::seeded()?;
    h.host.locks_per_statement.set(true);
    h.exec_direct("BEGIN")?;
    h.exec_direct(r#"DELETE FROM "document_projection" WHERE local_id = 'doc-2'"#)?;

    for (name, response, sql) in h.run_reads() {
        assert!(is_payload(&response), "{name} failed: {response:?}");
        assert_eq!(sql.first().map(String::as_str), Some("BEGIN"), "{name}");
        assert!(
            !sql.iter().any(|s| s == "COMMIT" || s == "ROLLBACK"),
            "{name} ended a transaction it did not begin: {sql:?}"
        );
    }

    // The outer transaction is still open and still the caller's to undo.
    h.exec_direct("ROLLBACK")?;
    h.host.locks_per_statement.set(false);
    let listed = h.ok(
        &format!("{DOCUMENTS}/ListDocuments"),
        &ListDocumentsRequest {
            container_id: "ctr-1".to_owned(),
        },
    )?;
    let listed = tearleads_proto::engine::v1::ListDocumentsResponse::decode(listed.as_slice())?;
    assert_eq!(listed.documents.len(), 3);
    Ok(())
}

#[test]
fn a_host_that_holds_its_lock_sees_no_transaction() -> TestRes {
    let mut h = Harness::seeded()?;
    for (name, response, sql) in h.run_reads() {
        assert!(is_payload(&response), "{name} failed: {response:?}");
        assert!(
            !sql.iter().any(|s| s == "BEGIN" || s == "COMMIT"),
            "{name} statements: {sql:?}"
        );
    }
    Ok(())
}
