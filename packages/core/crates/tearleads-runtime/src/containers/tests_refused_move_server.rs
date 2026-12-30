//! The server that a device with waiting moves talks to.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::documents::tests_child_projection_fixtures::add_metadata_document;
use crate::sync::tests_live_sync::empty_sync_ok_response;

/// Answers the engine's requests and keeps what it was asked, in order.
pub(crate) struct Server {
    /// The verified projection batch of each folder it serves. It refuses to
    /// show any other.
    pub(crate) folders: BTreeMap<String, Value>,
    /// The batch of the document that holds the name of each of these folders.
    pub(crate) names: BTreeMap<String, Value>,
    /// Its answer to a move, and to a question about a folder it does not serve.
    pub(crate) refusal: Value,
    /// HTTP status returned for `/move` requests (defaults to 403).
    pub(crate) move_status: u16,
    /// HTTP status returned for the content of a document.
    pub(crate) pull_status: u16,
    /// What the next listing of each parent reports.
    pub(crate) listed: Vec<Value>,
    pub(crate) removed: Vec<Value>,
    /// Compact `idsPage` items returned for `idsOnly: true` root-membership sweeps.
    pub(crate) root_ids_items: Vec<Value>,
    /// Optional previous leaf state by container ID so `POST /containers/{id}/revoke` succeeds.
    pub(crate) revoke_prev_states: BTreeMap<String, Value>,
    pub(crate) requests: Vec<String>,
}

impl Server {
    pub(super) fn answer(&mut self, url: &str, body: &Value) -> (u16, Value) {
        let path = url.strip_prefix("https://api.example").unwrap_or(url);
        self.requests.push(path.to_owned());
        if path.ends_with("/move")
            || path.ends_with("/containers/with-metadata-document")
            || path.ends_with("/documents")
        {
            return (self.move_status, self.refusal.clone());
        }
        if path.ends_with("/containers/writer-projections/query") {
            return self.projections(body);
        }
        if let Some(rest) = path.strip_prefix("/containers/")
            && let Some(cid) = rest.strip_suffix("/revoke")
            && let Some(prev) = self.revoke_prev_states.get(cid)
        {
            return (
                200,
                crate::remote::tests_remote_mutations_fixtures::build_share_ack(body, prev),
            );
        }
        if path.ends_with("/containers/parent-lanes/query") {
            return (200, self.listing(body));
        }
        if let Some(id) = path.strip_prefix("/documents/")
            && let Some(id) = id.strip_suffix("/sync")
        {
            let mut answer = empty_sync_ok_response(&[]);
            answer["documentId"] = json!(id);
            return (self.pull_status, answer);
        }
        if path.contains("/organization-memberships") {
            return (200, json!({ "memberships": [], "revision": "rev-0" }));
        }
        if path.ends_with("/auth/ws-ticket") {
            return (200, json!({ "ticket": "ws-again" }));
        }
        (200, json!({ "results": [] }))
    }

    /// One answer for all folders `body` asks for, sharing their bundles.
    fn projections(&self, body: &Value) -> (u16, Value) {
        let mut all = Value::Null;
        for id in body["containerIds"].as_array().unwrap() {
            let id = id.as_str().unwrap();
            let Some(mut batch) = self.folders.get(id).cloned() else {
                return (403, self.refusal.clone());
            };
            if body["includeMetadataDocument"] == json!(true)
                && let Some(name) = self.names.get(id)
            {
                add_metadata_document(&mut batch, name);
            }
            if all.is_null() {
                all = batch;
                continue;
            }
            for (hash, bundle) in batch["bundles"].as_object().unwrap() {
                all["bundles"][hash] = bundle.clone();
            }
            let results = batch["results"].as_array().unwrap().clone();
            all["results"].as_array_mut().unwrap().extend(results);
        }
        (200, all)
    }

    fn listing(&mut self, body: &Value) -> Value {
        let lanes = body["lanes"].as_array().unwrap();
        let of_lane = |rows: &mut Vec<Value>, lane: &Value| -> Vec<Value> {
            rows.extract_if(.., |row| row["parentId"] == lane["parentId"])
                .collect()
        };
        let results: Vec<Value> = lanes
            .iter()
            .map(|lane| {
                if lane["idsOnly"].as_bool().unwrap_or(false) {
                    return json!({
                        "laneId": lane["laneId"],
                        "idsPage": {
                            "items": self.root_ids_items,
                            "hasMore": false,
                            "nextWatermark": null
                        }
                    });
                }
                json!({
                    "laneId": lane["laneId"],
                    "page": {
                        "items": of_lane(&mut self.listed, lane),
                        "tombstones": of_lane(&mut self.removed, lane),
                        "hasMore": false, "nextWatermark": null
                    }
                })
            })
            .collect();
        json!({ "results": results })
    }
}
