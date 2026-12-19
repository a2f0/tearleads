//! Tests of the request log and of every way a request budget must fail.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{HttpMethod, HttpPort as _, HttpRequest, PortError};

use crate::cluster::SimCluster;
use crate::error::SimError;
use crate::request_log::{RequestBudget, SimRequestLog, SimRequestOutcome, route_key};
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
        log.record(device, &request, path, SimRequestOutcome::Answered(200));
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
    for (method, path, expected) in [
        (HttpMethod::Post, "/documents/d-1/sync", SYNC),
        (HttpMethod::Post, "/documents", "POST /documents"),
        (
            HttpMethod::Post,
            "/documents/pulls/query",
            "POST /documents/pulls/query",
        ),
        (
            HttpMethod::Post,
            "/documents/writer-projections/query",
            "POST /documents/writer-projections/query",
        ),
        (
            HttpMethod::Post,
            "/containers/parent-lanes/query",
            "POST /containers/parent-lanes/query",
        ),
        (
            HttpMethod::Post,
            "/containers/documents/query",
            "POST /containers/documents/query",
        ),
        (
            HttpMethod::Post,
            "/containers/with-metadata-document",
            "POST /containers/with-metadata-document",
        ),
        (
            HttpMethod::Post,
            "/containers/c-1/move",
            "POST /containers/:containerId/move",
        ),
        (
            HttpMethod::Get,
            "/auth/device-states/u-1?afterVersion=2",
            "GET /auth/device-states/:userId",
        ),
        (
            HttpMethod::Get,
            "/auth/user-identity/u-1",
            "GET /auth/user-identity/:userId",
        ),
        (
            HttpMethod::Get,
            "/principals/organization/o-1/policy",
            "GET /principals/organization/:organizationId/policy",
        ),
        (
            HttpMethod::Get,
            "/blobs/b-1/bytes",
            "GET /blobs/:blobId/bytes",
        ),
        (
            HttpMethod::Delete,
            "/blobs/stages/multipart/s-1",
            "DELETE /blobs/stages/multipart/:stageId",
        ),
        (
            HttpMethod::Get,
            "/organization-memberships",
            "GET /organization-memberships",
        ),
        (
            HttpMethod::Get,
            "/organizations/o-1/groups/g-1/containers",
            "GET /organizations/:organizationId/groups/:groupId/containers",
        ),
        (
            HttpMethod::Post,
            "/blobs/stages/multipart/s-1/parts/2/upload",
            "POST /blobs/stages/multipart/:stageId/parts/:partNumber/upload",
        ),
        (
            HttpMethod::Post,
            "/blobs/b-1/attachment-bindings/a-1/detach",
            "POST /blobs/:blobId/attachment-bindings/:bindingId/detach",
        ),
        (
            HttpMethod::Put,
            "/object-store/stage/s-1/2?signature=x",
            "PUT /object-store/stage/:stageId/:partNumber",
        ),
    ] {
        assert_eq!(route_key(method, path), expected);
    }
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
    assert_eq!(http.send(&request).unwrap().status, 200);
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
            SimRequestOutcome::Answered(200),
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
