//! Writer-projection routes of the simulated API.
//!
//! The server hands out signed projections that a device published when the
//! world was seeded. It serves every bundle in full: unlike the real API it
//! never answers with a citation of a bundle the client already holds, so
//! response sizes here say nothing about the real ones.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};

use crate::server_http::json_response;
use crate::server_types::SimServer;

/// One signed projection and the served manifest bundles it cites.
#[derive(Debug, Clone)]
pub struct SimSignedProjection {
    /// Owning organization.
    pub organization_id: String,
    /// Projection in the form the wire carries it, citing bundles by hash.
    pub projection: Value,
    /// Served manifest bundles by manifest hash.
    pub bundles: BTreeMap<String, Value>,
}

/// Signed projections by object ID.
#[derive(Debug, Clone, Default)]
pub struct SimProjections {
    /// Container writer projections by container ID.
    pub containers: BTreeMap<String, SimSignedProjection>,
    /// Document writer projections by document ID.
    pub documents: BTreeMap<String, SimSignedProjection>,
}

#[derive(Default)]
struct Batch {
    bundles: Map<String, Value>,
    policy_evidence: Map<String, Value>,
    results: Vec<Value>,
}

impl Batch {
    fn cite(&mut self, signed: &SimSignedProjection) {
        for (hash, bundle) in &signed.bundles {
            self.bundles.insert(hash.clone(), bundle.clone());
        }
        // Personal folders grant users directly, so no group policy is cited.
        self.policy_evidence.insert(
            signed.organization_id.clone(),
            json!({ "organizationPayloads": [] }),
        );
    }

    fn into_response(self) -> HttpResponse {
        json_response(
            200,
            &json!({
                "bundles": self.bundles,
                "omittedBundles": [],
                "policyEvidenceByOrganization": self.policy_evidence,
                "results": self.results,
            }),
        )
    }
}

/// Answers the routes of this module, or `None` for any other.
pub(crate) fn handle_projection_route(
    srv: &SimServer,
    req: &HttpRequest,
    path: &str,
) -> Option<HttpResponse> {
    if req.method != HttpMethod::Post {
        return None;
    }
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    match path {
        "/containers/writer-projections/query" => Some(container_projections(srv, &body)),
        "/documents/writer-projections/query" => Some(document_projections(srv, &body)),
        _ => None,
    }
}

fn requested_ids<'a>(body: &'a Value, field: &str) -> Vec<&'a str> {
    body.get(field)
        .and_then(Value::as_array)
        .map(|ids| ids.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

fn missing(id_field: &str, id: &str) -> Value {
    json!({
        id_field: id,
        "failure": { "status": 404, "code": "not_found", "error": "not found" },
    })
}

fn document_projections(srv: &SimServer, body: &Value) -> HttpResponse {
    let mut batch = Batch::default();
    for id in requested_ids(body, "documentIds") {
        let result = if let Some(signed) = srv.projections.documents.get(id) {
            batch.cite(signed);
            json!({ "documentId": id, "projection": signed.projection })
        } else {
            missing("documentId", id)
        };
        batch.results.push(result);
    }
    batch.into_response()
}

fn container_projections(srv: &SimServer, body: &Value) -> HttpResponse {
    let with_metadata = body.get("includeMetadataDocument").and_then(Value::as_bool) == Some(true);
    let mut batch = Batch::default();
    for id in requested_ids(body, "containerIds") {
        let Some(signed) = srv.projections.containers.get(id) else {
            batch.results.push(missing("containerId", id));
            continue;
        };
        batch.cite(signed);
        let mut result = json!({ "containerId": id, "projection": signed.projection });
        let metadata = srv
            .containers
            .get(id)
            .and_then(|c| srv.projections.documents.get(&c.metadata_document_id));
        if with_metadata
            && let Some(metadata) = metadata
            && let Some(fields) = result.as_object_mut()
        {
            batch.cite(metadata);
            let mut document = metadata.projection.clone();
            if let Some(document) = document.as_object_mut() {
                // The result's own projection is the authorizing path.
                document.remove("authorizingContainerPaths");
            }
            fields.insert("metadataDocument".to_owned(), document);
        }
        batch.results.push(result);
    }
    batch.into_response()
}
