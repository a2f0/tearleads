//! A server that Alice's device sends a note to, in [`super::served_organization_tests`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};

use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, authed_mock_client, status_resp,
};
use crate::sync_transport_tests::json_resp;

use super::SyncError;
use super::executor_workflows::DocumentSyncPrefetchOptions;
use super::projections_wire::HeldProjectionCitations;
use super::served_organization_tests::{DOCUMENT, FOLDER, NOTE, NOW, World};
use super::step_recipient_refresh_fixtures::CLOCK;

/// Answers queries with what is foreign and takes whatever it is sent.
pub(super) fn dishonest_server(
    identity: &Value,
    folder: &Value,
    document: Option<&Value>,
    req: &HttpRequest,
) -> HttpResponse {
    if req.url.ends_with("/auth/user-identity/stranger") {
        return json_resp(200, identity);
    }
    if req.url.contains("/auth/device-states/stranger") {
        return status_resp(404, &json!({ "error": "no devices" }));
    }
    if req.url.ends_with("/containers/writer-projections/query") {
        return encode_container_query_response(&[folder]);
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
pub(super) fn promote(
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
        "documents",
        NOTE,
        FOLDER,
        NOW,
    );
    (http.requests, result.map(drop))
}

/// Sends the edit of the note, which is `DOCUMENT`.
pub(super) fn sync(
    world: &mut World,
    server: impl Fn(&HttpRequest) -> HttpResponse,
) -> (Vec<RecordedRequest>, Result<(), SyncError>) {
    let mut exec = world.lane();
    let mut http = DynamicMockHttp::new(server);
    let result = exec.sync_document_with_prefetch(
        &mut world.db,
        &mut authed_mock_client(&mut http, &CLOCK),
        &PureRustBulkCrypto,
        &mut SplitMixRng(0x5143),
        &mut HeldProjectionCitations::default(),
        "documents",
        NOTE,
        DOCUMENT,
        DocumentSyncPrefetchOptions::default(),
        NOW,
    );
    (http.requests, result.map(drop))
}
