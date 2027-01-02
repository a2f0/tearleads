//! What a server answers to document syncs, and the client that asks for them.
#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpPort, HttpResponse, RngPort, StoragePort};
use tearleads_sqlite::NativeSqliteConnection;

use super::{FixedClock, TestRng};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::projections_wire::{
    HeldProjectionCitations, decode_document_writer_projections_batch,
};
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};

/// An answer of the API, with the header that names its version.
pub(crate) fn raw_resp(status: u16, body: Vec<u8>) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "X-Tearleads-Api-Version".to_owned(),
            value: "7".to_owned(),
        }],
        body,
    }
}

pub(crate) fn json_resp(status: u16, body: &Value) -> HttpResponse {
    raw_resp(status, serde_json::to_vec(body).unwrap())
}

/// A session of `user_id` with a token that no test looks at.
pub(crate) fn test_session(user_id: &str, issued_at_ms: u64) -> SessionContext {
    SessionContext {
        user_id: user_id.to_owned(),
        token: "tok-test".to_owned(),
        issued_at_ms,
        login_ws_ticket: None,
    }
}

/// A client with the session of `user-test`.
pub(crate) fn authed_client<'a, H: HttpPort + ?Sized>(
    http: &'a mut H,
    clock: &'a FixedClock,
) -> SyncHttpClient<'a, H, FixedClock> {
    let mut client = SyncHttpClient::new("https://api.tearleads.test", http, clock).unwrap();
    client
        .set_session(test_session("user-test", clock.0))
        .unwrap();
    client
}

/// The only page of the answer to a document sync.
/// Unless told otherwise, it accepts nothing, holds no updates and names no tracked LSN.
pub(crate) struct SyncPage<'a> {
    document_id: &'a str,
    commit_lsn: Option<&'a str>,
    accepted: Value,
    updates: Vec<Value>,
}

impl<'a> SyncPage<'a> {
    pub(crate) fn of(document_id: &'a str) -> Self {
        Self {
            document_id,
            commit_lsn: None,
            accepted: json!([]),
            updates: Vec::new(),
        }
    }

    pub(crate) const fn at_lsn(mut self, commit_lsn: &'a str) -> Self {
        self.commit_lsn = Some(commit_lsn);
        self
    }

    /// Accepts the sent updates with these ids.
    pub(crate) fn accepting(mut self, update_ids: Value) -> Self {
        self.accepted = update_ids;
        self
    }

    /// Accepts every update that the request `body` sends.
    pub(crate) fn accepting_sent(self, body: &Value) -> Self {
        let sent = body["outgoingUpdates"].as_array().into_iter().flatten();
        let ids = sent.map(|update| update["id"].clone()).collect();
        self.accepting(ids)
    }

    pub(crate) fn holding(mut self, updates: Vec<Value>) -> Self {
        self.updates = updates;
        self
    }

    pub(crate) fn json(self) -> Value {
        json!({
            "documentId": self.document_id,
            "acceptedOutgoingUpdateIds": self.accepted,
            "commitLsn": self.commit_lsn.unwrap_or("0/0"),
            "commitLsnMode": if self.commit_lsn.is_some() { "tracked" } else { "untracked" },
            "contentKeyBundles": [],
            "pullPage": {
                "hasMore": false,
                "nextCursor": Value::Null,
                "throughUpdateCount": self.updates.len(),
                "throughUpdateId": self.updates.last().map(|update| update["id"].clone()),
            },
            "updates": self.updates,
        })
    }
}

/// The projection of `document_id` in `answer` to a query for it alone.
pub(crate) fn served_document(
    answer: &Value,
    document_id: &str,
    held: &HeldProjectionCitations,
) -> Value {
    let ids = [document_id.to_owned()];
    let batch = decode_document_writer_projections_batch(answer, &ids, held).unwrap();
    let (_, projection) = batch.results.into_iter().next().unwrap().into_answer();
    projection.unwrap()
}

/// What a step works with that reads no files, and with no document open.
pub(crate) type TestStepDeps<'a, S = NativeSqliteConnection, R = TestRng> =
    StepRuntimeDeps<'a, ConcreteStepPorts<S, PureRustBulkCrypto, R>>;

pub(crate) fn step_deps<'a, S: StoragePort, R: RngPort>(
    exec: &'a mut DefaultSyncLaneExecutor,
    storage: &'a mut S,
    rng: &'a mut R,
    held_citations: &'a mut HeldProjectionCitations,
    env: StepHttpEnv<'a>,
) -> TestStepDeps<'a, S, R> {
    StepRuntimeDeps {
        exec,
        storage,
        blob_store: None,
        crypto: &PureRustBulkCrypto,
        rng,
        held_citations,
        editing_sessions: None,
        env,
    }
}
