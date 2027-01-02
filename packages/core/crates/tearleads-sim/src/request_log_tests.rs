//! Tests of the request log and of every way a request budget must fail.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{HttpMethod, HttpPort as _, HttpRequest, PortError};

use crate::server_http::json_response;

use crate::cluster::SimCluster;
use crate::error::SimError;
use crate::request_log::{
    RequestBudget, SimRequestLog, SimRequestOutcome, listed_items, logged_path, route_key,
};
use crate::server_http::{SIM_API_ORIGIN, SIM_R2_ORIGIN, SimHttpPort};

const SYNC: &str = "POST /documents/:documentId/sync";
const TICKET: &str = "POST /auth/ws-ticket";

fn log_of(entries: &[(&str, &str, usize)]) -> SimRequestLog {
    let mut log = SimRequestLog::default();
    for (device, path, bytes) in entries {
        let request = HttpRequest {
            method: HttpMethod::Post,
            url: format!("{SIM_API_ORIGIN}{path}"),
            headers: Vec::new(),
            body: vec![b'x'; *bytes],
        };
        let answer = Ok(json_response(200, &serde_json::Value::Null));
        log.record(device, &request, path, &answer);
    }
    log
}

fn failure(budget: &RequestBudget, log: &SimRequestLog) -> String {
    let start = SimRequestLog::default().mark();
    match budget.check("phase", &log.since(start, "a")) {
        Err(SimError::RequestBudget(text)) => text,
        other => panic!("expected a budget failure, got {other:?}"),
    }
}

#[test]
fn route_keys_match_the_typescript_budget_names() {
    for route in [
        "/auth/device-states/:userId",
        "/auth/user-identity/:userId",
        "/blobs/:blobId/attachment-bindings/:bindingId/detach",
        "/blobs/:blobId/bytes",
        "/blobs/stages/multipart",
        "/blobs/stages/multipart/:stageId",
        "/blobs/stages/multipart/:stageId/parts/:partNumber/upload",
        "/containers/:containerId/move",
        "/containers/documents/query",
        "/containers/parent-lanes/query",
        "/containers/with-metadata-document",
        "/documents",
        "/documents/:documentId/sync",
        "/documents/pulls/query",
        "/documents/writer-projections/query",
        "/object-store/stage/:stageId/:partNumber",
        "/organization-memberships",
        "/organizations/:organizationId/groups/:groupId/containers",
        "/principals/organization/:organizationId/policy",
    ] {
        let path = format!("{}?afterVersion=2", route.replace(':', "id-of-"));
        assert_eq!(route_key(HttpMethod::Get, &path), format!("GET {route}"));
    }
    assert_eq!(route_key(HttpMethod::Post, "/documents/d-1/sync"), SYNC);
}

#[test]
fn budget_accepts_only_the_requests_it_names() {
    let log = log_of(&[
        ("a", "/auth/ws-ticket", 0),
        ("b", "/documents/d-1/sync", 900),
        ("a", "/documents/d-1/sync", 40),
    ]);
    let start = SimRequestLog::default().mark();
    RequestBudget::none()
        .exactly(TICKET, 1)
        .at_most(SYNC, 1)
        .body_bytes_at_most(SYNC, 40)
        .check("phase", &log.since(start, "a"))
        .expect("device b's request must not count against device a");
    RequestBudget::none()
        .check("later", &log.since(log.mark(), "a"))
        .expect("nothing was sent after the mark");
}

#[test]
fn budget_reports_each_kind_of_overrun() {
    let log = log_of(&[
        ("a", "/auth/ws-ticket", 0),
        ("a", "/documents/d-1/sync", 41),
    ]);
    let within = RequestBudget::none().exactly(TICKET, 1).exactly(SYNC, 1);

    let too_many = failure(&within.clone().exactly(SYNC, 0), &log);
    assert!(
        too_many.contains("sent 1, budget 0..=0"),
        "missing overrun in {too_many}"
    );
    let too_few = failure(&within.clone().exactly(TICKET, 2), &log);
    assert!(
        too_few.contains("sent 1, budget 2..=2"),
        "missing shortfall in {too_few}"
    );
    let unlisted = failure(&RequestBudget::none().exactly(TICKET, 1), &log);
    assert!(
        unlisted.contains("not in the budget") && unlisted.contains("/documents/d-1/sync"),
        "missing unlisted route in {unlisted}"
    );
    // A count set after the cap keeps the cap.
    let too_big = failure(
        &within.clone().body_bytes_at_most(SYNC, 40).at_most(SYNC, 1),
        &log,
    );
    assert!(
        too_big.contains("took 41 bytes, budget 40"),
        "missing byte overrun in {too_big}"
    );
    let typo = failure(&within.body_bytes_at_most("POST /document", 1), &log);
    assert!(
        typo.contains("POST /document: sent 0, budget 1..=0"),
        "a cap on an unknown route must fail, got {typo}"
    );
    let capped_first = RequestBudget::none()
        .exactly(TICKET, 1)
        .body_bytes_at_most(SYNC, 40)
        .exactly(SYNC, 1);
    let too_big = failure(&capped_first, &log);
    assert!(
        too_big.contains("took 41 bytes, budget 40"),
        "a cap given before the count was lost in {too_big}"
    );
}

#[test]
fn server_logs_answered_and_unreachable_requests() {
    let cluster = SimCluster::new(11, 1).unwrap();
    let device_id = cluster.devices[0].device_id.clone();
    let mark = cluster.server.lock().unwrap().requests.mark();
    let mut http = SimHttpPort::new(
        device_id.clone(),
        std::sync::Arc::clone(&cluster.server),
        cluster.base_clock.clone(),
    );
    let request = HttpRequest {
        method: HttpMethod::Post,
        url: format!("{SIM_API_ORIGIN}/auth/challenge"),
        headers: Vec::new(),
        body: b"{}".to_vec(),
    };
    assert_eq!(http.send(&request).unwrap().status, 400);
    cluster
        .server
        .lock()
        .unwrap()
        .faults
        .partitioned_devices
        .insert(device_id.clone());
    assert!(matches!(http.send(&request), Err(PortError::Network(_))));

    let seen = cluster
        .server
        .lock()
        .unwrap()
        .requests
        .since(mark, &device_id);
    let outcomes: Vec<_> = seen.iter().map(|r| r.outcome).collect();
    assert_eq!(
        outcomes,
        [
            SimRequestOutcome::Answered(400),
            SimRequestOutcome::Unreachable
        ]
    );
    let object = HttpRequest {
        method: HttpMethod::Get,
        url: format!("{SIM_R2_ORIGIN}/blob/b-1"),
        headers: Vec::new(),
        body: Vec::new(),
    };
    assert!(http.send(&object).is_err());
    let log = cluster.server.lock().unwrap().requests.clone();
    let last = log.since(mark, &device_id).pop().unwrap();
    assert_eq!(last.route, "GET /object-store/blob/:blobId");
    assert_eq!(seen[0].route, "POST /auth/challenge");
    assert_eq!(seen[0].body, b"{}");
}

#[test]
fn another_origin_is_never_taken_for_the_api() {
    let api = "http://127.0.0.1:8787";
    for (url, path) in [
        ("http://127.0.0.1:8787/auth/verify", "/auth/verify"),
        ("http://127.0.0.1:8787?a=1", "?a=1"),
        (
            "http://127.0.0.1:87870/bucket/file",
            "/object-store/bucket/file",
        ),
        (
            "https://store.example/bucket/file",
            "/object-store/bucket/file",
        ),
    ] {
        assert_eq!(logged_path(api, url), path);
    }
}

#[test]
fn a_listing_names_every_kind_of_lane() {
    let body = serde_json::json!({ "results": [
        { "laneId": "a", "page": { "items": [{ "id": "1" }], "tombstones": [{ "containerId": "2" }] } },
        { "laneId": "b", "page": { "heads": [{ "documentId": "3" }] } },
        { "laneId": "c", "idsPage": { "items": [{ "id": "4" }] } },
        { "laneId": "d", "failure": { "status": 403, "error": "Forbidden" } },
    ] });
    let listed = listed_items(&json_response(200, &body));
    let expected = [
        "a items 1",
        "a tombstones 2",
        "b heads 3",
        "c ids 4",
        "d failure 403",
    ];
    assert_eq!(listed, expected);
}
