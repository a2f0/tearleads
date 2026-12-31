//! A server that Alice's device sends a note to, in [`crate::sync::trust::served_organization_tests`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::encode_document_query_response;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, authed_mock_client, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;

use crate::sync::SyncError;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_workflows::DocumentSyncPrefetchOptions;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::CLOCK;
use crate::sync::trust::served_organization_tests::fixtures::{NOW, answer_for_stranger};
use crate::sync::trust::served_organization_tests::{DOCUMENT, FOLDER, NOTE, World};

/// Answers queries with what is foreign and takes whatever it is sent.
pub(in crate::sync) fn dishonest_server(
    identity: &Value,
    folder: &Value,
    document: Option<&Value>,
    req: &HttpRequest,
) -> HttpResponse {
    if let Some(answer) = answer_for_stranger(identity, folder, req) {
        return answer;
    }
    if req.url.ends_with("/documents/writer-projections/query") {
        return encode_document_query_response(document.unwrap());
    }
    if !req.url.ends_with("/sync") {
        return status_resp(500, &json!({ "error": "kept what it was sent" }));
    }
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let ids: Vec<Value> = body["outgoingUpdates"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|update| update["id"].clone())
        .collect();
    json_resp(
        200,
        &json!({
            "documentId": DOCUMENT, "acceptedOutgoingUpdateIds": ids,
            "commitLsn": "0/16B3748", "commitLsnMode": "tracked", "contentKeyBundles": [],
            "pullPage": { "hasMore": false, "nextCursor": null,
                "throughUpdateCount": 0, "throughUpdateId": null },
            "updates": [],
        }),
    )
}

/// Sends the note of `world` as a new document.
pub(in crate::sync) fn promote(
    world: &mut World,
    server: impl Fn(&HttpRequest) -> HttpResponse,
) -> (Vec<RecordedRequest>, Result<(), SyncError>) {
    let mut exec = world.lane();
    let mut http = DynamicMockHttp::new(server);
    let result = exec.promote_local_document(
        &mut world.db,
        &mut authed_mock_client(&mut http, &CLOCK),
        &mut SplitMixRng(0x9401),
        &mut HeldProjectionCitations::default(),
        crate::sync::PromoteLocalDocumentParams::new("documents", NOTE, FOLDER, NOW),
    );
    (http.requests, result.map(drop))
}

/// Sends the edit of the note, which is `DOCUMENT`.
pub(in crate::sync) fn sync(
    world: &mut World,
    server: impl Fn(&HttpRequest) -> HttpResponse,
) -> (Vec<RecordedRequest>, Result<(), SyncError>) {
    let mut exec = world.lane();
    let mut http = DynamicMockHttp::new(server);
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut rng = SplitMixRng(0x5143);
    let mut held = HeldProjectionCitations::default();
    let mut ports = crate::sync::coordinator::SyncLanePorts::new(
        &mut world.db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    let result = exec.sync_document_with_prefetch(
        &mut ports,
        crate::sync::coordinator::DocumentSyncTarget::new("documents", NOTE, DOCUMENT, NOW),
        DocumentSyncPrefetchOptions::default(),
    );
    (http.requests, result.map(drop))
}
