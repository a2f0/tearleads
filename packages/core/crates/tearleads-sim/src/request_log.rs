//! Per-request log kept by [`crate::SimServer`], and the request budgets that
//! scenarios assert against it.
//!
//! A budget names every route a scenario may call. A route it does not name
//! fails the check, so a new request cannot slip in under a total. Route keys
//! match the ones `packages/app/test/helpers/proxiedApiRequestBudget.ts` uses.
//! Only request bodies have byte limits: the simulator writes its own
//! responses, so their size says nothing about the real API.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};

use crate::error::SimError;

/// How one request ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SimRequestOutcome {
    /// The server answered with this HTTP status.
    Answered(u16),
    /// The network partition swallowed the request. It still counts against a
    /// budget, because the client did send it.
    Unreachable,
}

/// One request a device sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SimRequestRecord {
    /// Device that sent the request.
    pub device_id: String,
    /// Method and normalized path, such as `POST /documents/:documentId/sync`.
    pub route: String,
    /// Path with its real IDs and query, without the origin.
    pub path: String,
    /// Request body, as sent.
    pub body: Vec<u8>,
    /// How the request ended.
    pub outcome: SimRequestOutcome,
    /// The `code` of a refusal, when the server names one.
    pub code: Option<String>,
    /// The folders and notes that a change listing named, sorted.
    pub listed: Vec<String>,
}

/// Position in a [`SimRequestLog`], taken before the phase a budget covers.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RequestMark(usize);

/// Every request the simulated server has seen, in the order devices sent them.
#[derive(Debug, Clone, Default)]
pub struct SimRequestLog {
    records: Vec<SimRequestRecord>,
}

impl SimRequestLog {
    pub(crate) fn record(
        &mut self,
        device_id: &str,
        request: &HttpRequest,
        path: &str,
        answer: &Result<HttpResponse, PortError>,
    ) {
        self.records.push(SimRequestRecord {
            device_id: device_id.to_owned(),
            route: route_key(request.method, path),
            path: path.to_owned(),
            body: request.body.clone(),
            outcome: answer
                .as_ref()
                .map_or(SimRequestOutcome::Unreachable, |response| {
                    SimRequestOutcome::Answered(response.status)
                }),
            code: answer.as_ref().ok().and_then(refusal_code),
            listed: answer.as_ref().map(listed_items).unwrap_or_default(),
        });
    }

    /// Marks the current end of the log.
    #[must_use]
    pub fn mark(&self) -> RequestMark {
        RequestMark(self.records.len())
    }

    /// Requests `device_id` sent since `mark`.
    #[must_use]
    pub fn since(&self, mark: RequestMark, device_id: &str) -> Vec<SimRequestRecord> {
        self.records
            .iter()
            .skip(mark.0)
            .filter(|record| record.device_id == device_id)
            .cloned()
            .collect()
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct RouteLimit {
    min: usize,
    max: usize,
    max_body_bytes: Option<usize>,
}

/// The requests a scenario may send, by route.
#[derive(Debug, Clone, Default)]
pub struct RequestBudget {
    routes: BTreeMap<String, RouteLimit>,
}

impl RequestBudget {
    /// A budget that allows no request at all.
    #[must_use]
    pub fn none() -> Self {
        Self::default()
    }

    /// Requires exactly `count` requests to `route`. Prefer this over
    /// [`Self::at_most`], which also passes when nothing happened.
    #[must_use]
    pub fn exactly(self, route: &str, count: usize) -> Self {
        self.limit(route, count, count)
    }

    /// Allows up to `count` requests to `route`.
    #[must_use]
    pub fn at_most(self, route: &str, count: usize) -> Self {
        self.limit(route, 0, count)
    }

    /// Caps the summed request body bytes of a route already in the budget.
    #[must_use]
    pub fn body_bytes_at_most(mut self, route: &str, bytes: usize) -> Self {
        // A cap on a route nobody allowed is a budget typo. Requiring one
        // request of a route that allows none makes the check report it.
        let typo = RouteLimit {
            min: 1,
            max: 0,
            max_body_bytes: None,
        };
        let limit = self.routes.entry(route.to_owned()).or_insert(typo);
        limit.max_body_bytes = Some(bytes);
        self
    }

    fn limit(mut self, route: &str, min: usize, max: usize) -> Self {
        let limit = self.routes.entry(route.to_owned()).or_default();
        limit.min = min;
        limit.max = max;
        self
    }

    /// Checks `requests` against this budget.
    ///
    /// # Errors
    /// Returns [`SimError::RequestBudget`] listing every route out of budget,
    /// followed by the full request volume.
    pub fn check(&self, label: &str, requests: &[SimRequestRecord]) -> Result<(), SimError> {
        let mut seen: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
        for request in requests {
            let entry = seen.entry(request.route.as_str()).or_default();
            entry.0 += 1;
            entry.1 += request.body.len();
        }
        let mut problems = Vec::new();
        for (route, limit) in &self.routes {
            let (count, bytes) = seen.get(route.as_str()).copied().unwrap_or_default();
            if count < limit.min || count > limit.max {
                problems.push(format!(
                    "{route}: sent {count}, budget {}..={}",
                    limit.min, limit.max
                ));
            }
            if let Some(max_bytes) = limit.max_body_bytes
                && bytes > max_bytes
            {
                problems.push(format!(
                    "{route}: request bodies took {bytes} bytes, budget {max_bytes}"
                ));
            }
        }
        for (route, (count, _)) in &seen {
            if !self.routes.contains_key(*route) {
                problems.push(format!("{route}: sent {count}, not in the budget"));
            }
        }
        if problems.is_empty() {
            return Ok(());
        }
        Err(SimError::RequestBudget(format!(
            "{label}\n{}\nrequest volume:\n{}",
            problems.join("\n"),
            summarize_requests(requests)
        )))
    }
}

/// One line per request in send order, for failure messages and calibration.
#[must_use]
pub fn summarize_requests(requests: &[SimRequestRecord]) -> String {
    let mut out = String::new();
    for request in requests {
        let outcome = match request.outcome {
            SimRequestOutcome::Answered(status) => status.to_string(),
            SimRequestOutcome::Unreachable => "unreachable".to_owned(),
        };
        let _ = writeln!(
            out,
            "  {} [{outcome}, {} B] {}",
            request.route,
            request.body.len(),
            request.path
        );
    }
    out
}

/// Origin of the object store in a logged path, whose signed URLs hold no
/// secret here.
const OBJECT_STORE: &str = "/object-store";

/// The path to log for `url`: without the origin if it is the API's, and under
/// [`OBJECT_STORE`] if it is any other.
pub(crate) fn logged_path(api_origin: &str, url: &str) -> String {
    let path = url.strip_prefix(api_origin);
    if let Some(path) = path.filter(|path| path.is_empty() || path.starts_with(['/', '?'])) {
        return path.to_owned();
    }
    let host_and_path = url.split_once("://").map_or(url, |(_, rest)| rest);
    let path = host_and_path.split_once('/').map_or("", |(_, path)| path);
    format!("{OBJECT_STORE}/{path}")
}

fn refusal_code(response: &HttpResponse) -> Option<String> {
    if response.status < 400 {
        return None;
    }
    let body: Value = serde_json::from_slice(&response.body).ok()?;
    body.get("code")?.as_str().map(str::to_owned)
}

/// What the lanes of `POST /containers/…/query` name, as `<lane> items <id>`, and
/// the lanes that were refused, as `<lane> failure <status>`.
pub(crate) fn listed_items(response: &HttpResponse) -> Vec<String> {
    let Ok(body) = serde_json::from_slice::<Value>(&response.body) else {
        return Vec::new();
    };
    let text = |value: &Value, name: &str| value.get(name)?.as_str().map(str::to_owned);
    let mut listed = Vec::new();
    for lane in body
        .get("results")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let lane_id = text(lane, "laneId").unwrap_or_default();
        if let Some(status) = lane.pointer("/failure/status") {
            listed.push(format!("{lane_id} failure {status}"));
        }
        for (kind, list) in [
            ("items", "/page/items"),
            ("heads", "/page/heads"),
            ("tombstones", "/page/tombstones"),
            ("ids", "/idsPage/items"),
        ] {
            let named = lane.pointer(list).and_then(Value::as_array);
            for item in named.into_iter().flatten() {
                let mut id_fields = ["id", "documentId", "containerId"].into_iter();
                if let Some(id) = id_fields.find_map(|field| text(item, field)) {
                    listed.push(format!("{lane_id} {kind} {id}"));
                }
            }
        }
    }
    listed.sort();
    listed
}

/// Paths that hold IDs. A segment that starts with a colon stands for any one
/// segment, and every other path is its own route.
const ROUTES: [&str; 33] = [
    "/auth/user-identity/:userId",
    "/auth/device-states/:userId",
    "/organizations/:organizationId/groups",
    "/organizations/:organizationId/groups/:groupId/containers",
    "/organizations/:organizationId/groups/:groupId/policy-commit",
    "/organizations/:organizationId/policy-history",
    "/organizations/:organizationId/read-model",
    "/organizations/:organizationId/billing",
    "/organizations/:organizationId/directory",
    "/organizations/:organizationId/data-usage",
    "/organizations/:organizationId/grants",
    "/principals/group/:groupId/policy",
    "/principals/organization/:organizationId/policy",
    "/containers/:containerId/share",
    "/containers/:containerId/move",
    "/containers/:containerId/rekey",
    "/containers/:containerId/revoke",
    "/containers/:containerId/recite",
    "/containers/:containerId/kek-log",
    "/documents/:documentId/sync",
    "/documents/:documentId/link",
    "/documents/:documentId/unlink",
    "/documents/:documentId/dek-log",
    "/documents/:documentId/attachments",
    "/documents/:documentId/purge",
    "/blobs/:blobId/attachment-bindings",
    "/blobs/:blobId/attachment-bindings/:bindingId/detach",
    "/blobs/stages/multipart/:stageId/parts/:partNumber/upload",
    "/blobs/stages/multipart/:stageId",
    "/blobs/:blobId/bytes",
    "/blobs/:blobId/download",
    "/object-store/stage/:stageId/:partNumber",
    "/object-store/blob/:blobId",
];

fn is_route(route: &str, path: &str) -> bool {
    route.split('/').count() == path.split('/').count()
        && route
            .split('/')
            .zip(path.split('/'))
            .all(|(expected, segment)| {
                expected == segment || (expected.starts_with(':') && !segment.is_empty())
            })
}

/// Builds the route key of `method` and `path`, replacing IDs by their names.
pub(crate) fn route_key(method: HttpMethod, path: &str) -> String {
    let verb = match method {
        HttpMethod::Get => "GET",
        HttpMethod::Post => "POST",
        HttpMethod::Put => "PUT",
        HttpMethod::Patch => "PATCH",
        HttpMethod::Delete => "DELETE",
    };
    let pathname = path.split('?').next().unwrap_or(path);
    let route = ROUTES.into_iter().find(|route| is_route(route, pathname));
    format!("{verb} {}", route.unwrap_or(pathname))
}
