//! Writer-projection routes of the simulated API.
//!
//! The server hands out signed projections that a device published when the
//! world was seeded. It serves every bundle in full: unlike the real API it
//! never answers with a citation of a bundle the client already holds, so
//! response sizes here say nothing about the real ones.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};

use crate::server_http::json_response;
use crate::server_key_log::handle_key_log_route;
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
    /// Every key a container had, oldest first, by container ID.
    pub container_key_logs: BTreeMap<String, Vec<Value>>,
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
    authed_user: &str,
    req: &HttpRequest,
    path: &str,
) -> Option<HttpResponse> {
    if req.method == HttpMethod::Get {
        return handle_key_log_route(srv, authed_user, path);
    }
    if req.method != HttpMethod::Post {
        return None;
    }
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    match path {
        "/containers/writer-projections/query" => {
            Some(container_projections(srv, authed_user, &body))
        }
        "/documents/writer-projections/query" => {
            Some(document_projections(srv, authed_user, &body))
        }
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

fn forbidden(id_field: &str, id: &str) -> Value {
    json!({
        id_field: id,
        "failure": { "status": 403, "code": "forbidden", "error": "Forbidden" },
    })
}

/// A document's projection, with every folder state behind the ones it cites. A
/// client checks each of them, also for a folder that the document has left.
fn served_document(signed: &SimSignedProjection) -> Value {
    let mut served = signed.projection.clone();
    let paths = served.get("documentManifestContainerPaths");
    let mut pending: Vec<String> = paths
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .flat_map(hashes)
        .collect();
    let mut behind = BTreeSet::new();
    while let Some(hash) = pending.pop() {
        let Some(bundle) = signed.bundles.get(&hash) else {
            continue;
        };
        if behind.insert(hash) {
            for cited in [
                "/event/event/previousManifestHash",
                "/event/event/dependencyManifestHashes",
                "/event/body/parentManifestHash",
            ] {
                pending.extend(bundle.pointer(cited).into_iter().flat_map(hashes));
            }
        }
    }
    if let Some(fields) = served.as_object_mut() {
        let history = "documentContainerManifestHistory".to_owned();
        fields.insert(history, json!(behind));
    }
    served
}

/// One manifest hash, or a list of them.
fn hashes(value: &Value) -> Vec<String> {
    let listed = value
        .as_array()
        .map_or(std::slice::from_ref(value), Vec::as_slice);
    let texts = listed.iter().filter_map(Value::as_str);
    texts.map(str::to_owned).collect()
}

fn document_projections(srv: &SimServer, authed_user: &str, body: &Value) -> HttpResponse {
    let mut batch = Batch::default();
    let tracked = srv.has_tracked_container_grants();
    for id in requested_ids(body, "documentIds") {
        if tracked
            && let Some(doc) = srv.documents.get(id)
            && !doc
                .linked_container_ids
                .iter()
                .any(|cid| srv.effective_container_access(cid, authed_user).is_some())
        {
            batch.results.push(forbidden("documentId", id));
            continue;
        }
        let result = if let Some(signed) = srv.projections.documents.get(id) {
            batch.cite(signed);
            json!({ "documentId": id, "projection": served_document(signed) })
        } else {
            missing("documentId", id)
        };
        batch.results.push(result);
    }
    batch.into_response()
}

fn container_projections(srv: &SimServer, authed_user: &str, body: &Value) -> HttpResponse {
    let with_metadata = body.get("includeMetadataDocument").and_then(Value::as_bool) == Some(true);
    let mut batch = Batch::default();
    let tracked = srv.has_tracked_container_grants();
    for id in requested_ids(body, "containerIds") {
        let Some(signed) = srv.projections.containers.get(id) else {
            batch.results.push(missing("containerId", id));
            continue;
        };
        if tracked && srv.effective_container_access(id, authed_user).is_none() {
            batch.results.push(forbidden("containerId", id));
            continue;
        }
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
            let mut document = served_document(metadata);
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

#[derive(Clone, Copy)]
pub(crate) struct SimRequestActor<'a> {
    pub(crate) device_id: &'a str,
    pub(crate) authed_user: &'a str,
}

pub(crate) struct ContainerMutationRequest<'a> {
    pub(crate) actor: SimRequestActor<'a>,
    pub(crate) container_id: &'a str,
    pub(crate) action: &'a str,
    pub(crate) query: &'a str,
    pub(crate) req_body: &'a Value,
    pub(crate) now_iso: &'a str,
}

pub(crate) struct ContainerTargetAuth<'a> {
    pub(crate) actor: SimRequestActor<'a>,
    pub(crate) prev_hash: Option<&'a str>,
    pub(crate) body: &'a Value,
    pub(crate) cid: &'a str,
    pub(crate) event_org_id: &'a str,
    pub(crate) event_type: &'a str,
}

pub(crate) struct ContainerStateCommit<'a> {
    pub(crate) full_bundle: &'a Value,
    pub(crate) req_body: &'a Value,
    pub(crate) event_type: &'a str,
    pub(crate) now_iso: &'a str,
}

pub(crate) struct ContainerKekAckInput<'a> {
    pub(crate) full_bundle: &'a Value,
    pub(crate) key_epoch: &'a Value,
    pub(crate) keyring: Option<&'a Value>,
    pub(crate) wraps: &'a [Value],
    pub(crate) manifest_history: &'a [Value],
    pub(crate) container_id: &'a str,
    pub(crate) org_id: &'a str,
    pub(crate) timestamps: (&'a str, &'a str),
}

pub(crate) struct ContainerProjectionUpdate<'a> {
    pub(crate) served: Value,
    pub(crate) kek_level: Value,
    pub(crate) prev_proj: Option<&'a SimSignedProjection>,
    pub(crate) parent_id: Option<&'a str>,
    pub(crate) cid: &'a str,
    pub(crate) org_id: &'a str,
    pub(crate) metadata_doc_id: &'a str,
    pub(crate) next_hash: &'a str,
}

pub(crate) struct CreatedDocumentRecord<'a> {
    pub(crate) ctr_proj: SimSignedProjection,
    pub(crate) served: Value,
    pub(crate) ckb: &'a Value,
    pub(crate) hashes: (&'a str, &'a str),
    pub(crate) now_iso: &'a str,
}

pub(crate) struct DocManifestDerivationInput<'a> {
    pub(crate) epoch: u64,
    pub(crate) prev_hash: Option<&'a str>,
    pub(crate) expected_hash: Option<&'a str>,
    pub(crate) linked_ids: &'a [String],
    pub(crate) body: &'a Value,
    pub(crate) event: &'a Value,
    pub(crate) doc_id: &'a str,
    pub(crate) org_id: &'a str,
    pub(crate) event_hash: &'a str,
}

pub(crate) struct LinkSetValidationInput<'a> {
    pub(crate) actor: SimRequestActor<'a>,
    pub(crate) is_link: bool,
    pub(crate) prev_hash: Option<&'a str>,
    pub(crate) body: &'a Value,
    pub(crate) doc_id: &'a str,
    pub(crate) event_org_id: &'a str,
    pub(crate) target_cid: &'a str,
}

pub(crate) struct LinkSetCommitInput<'a> {
    pub(crate) is_link: bool,
    pub(crate) next_ck_epoch: u32,
    pub(crate) served: Value,
    pub(crate) req_ckb: &'a Value,
    pub(crate) next_linked: &'a [String],
    pub(crate) ids: (&'a str, &'a str, &'a str),
    pub(crate) next_hashes: (&'a str, &'a str),
    pub(crate) event_type: &'a str,
    pub(crate) now_iso: &'a str,
}
