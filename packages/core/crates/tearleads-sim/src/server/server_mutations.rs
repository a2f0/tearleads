//! Verified client-initiated mutation route dispatcher and the carried-rekey
//! rules of a rotation for [`SimServer`].

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};

use crate::server_http::json_response;
use crate::server_mutations_container_create::handle_create_container_with_metadata;
use crate::server_mutations_containers::handle_container_mutation;
use crate::server_mutations_doc_create::handle_create_document;
use crate::server_mutations_docs::handle_document_link_set;
use crate::server_projections::{ContainerMutationRequest, SimRequestActor};
use crate::server_types::SimServer;

/// Dispatches verified client-initiated container and document mutation routes.
pub(crate) fn handle_mutation_route(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    req: &HttpRequest,
    path: &str,
    now_iso: &str,
) -> Option<HttpResponse> {
    if req.method != HttpMethod::Post {
        return None;
    }
    let (pathname, query) = path.split_once('?').unwrap_or((path, ""));
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    if pathname == "/containers/with-metadata-document" {
        return Some(handle_create_container_with_metadata(
            srv,
            device_id,
            authed_user,
            &body,
            now_iso,
        ));
    }
    if pathname == "/documents" {
        return Some(handle_create_document(
            srv,
            device_id,
            authed_user,
            &body,
            now_iso,
        ));
    }
    if let Some(rest) = pathname.strip_prefix("/documents/") {
        if let Some(doc_id) = rest.strip_suffix("/link") {
            return Some(handle_document_link_set(
                srv,
                device_id,
                authed_user,
                doc_id,
                true,
                &body,
                now_iso,
            ));
        }
        if let Some(doc_id) = rest.strip_suffix("/unlink") {
            return Some(handle_document_link_set(
                srv,
                device_id,
                authed_user,
                doc_id,
                false,
                &body,
                now_iso,
            ));
        }
    }
    if let Some(rest) = pathname.strip_prefix("/containers/")
        && let Some((cid, action)) = rest.split_once('/')
        && !cid.is_empty()
        && matches!(action, "move" | "share" | "rekey" | "revoke" | "recite")
    {
        return Some(handle_container_mutation(
            srv,
            &ContainerMutationRequest {
                actor: SimRequestActor {
                    device_id,
                    authed_user,
                },
                container_id: cid,
                action,
                query,
                req_body: &body,
                now_iso,
            },
        ));
    }
    None
}

/// Computes the parent-first owed carried-rekey closure below `rotated_id`
/// matching `grantedPathCurrency.ts:100-251`:
/// - Every proper ancestor strictly below `rotated_id` of a directly granted container
///   (`includeSelf: false`: the grantee repairs its own container).
/// - Every container strictly below `rotated_id` holding a multi-linked document
///   (`>= 2` active linked containers) and its proper ancestors strictly below `rotated_id`
///   (`includeSelf: true`).
pub(crate) fn required_carried_rekey_descendants(
    srv: &SimServer,
    descendants: &[String],
) -> Vec<String> {
    use std::collections::BTreeSet;
    let desc_set: BTreeSet<&str> = descendants.iter().map(String::as_str).collect();
    let mut owed: BTreeSet<String> = BTreeSet::new();
    let walk_up = |owed: &mut BTreeSet<String>, start: Option<&str>| {
        let mut cur = start;
        for _ in 0..64 {
            let Some(id) = cur else { break };
            if !desc_set.contains(id) {
                break;
            }
            owed.insert(id.to_owned());
            cur = srv.containers.get(id).and_then(|c| c.parent_id.as_deref());
        }
    };
    for cid in descendants {
        let has_direct_grant = srv
            .container_access_levels
            .get(cid)
            .is_some_and(|m| !m.is_empty())
            || srv
                .container_group_grants
                .get(cid)
                .is_some_and(|m| !m.is_empty());
        if has_direct_grant {
            let parent = srv.containers.get(cid).and_then(|c| c.parent_id.as_deref());
            walk_up(&mut owed, parent);
        }
    }
    for doc in srv.documents.values() {
        let active_links: Vec<&str> = doc
            .linked_container_ids
            .iter()
            .filter(|id| srv.containers.get(id.as_str()).is_some_and(|c| !c.revoked))
            .map(String::as_str)
            .collect();
        if active_links.len() >= 2 {
            for cid in active_links {
                walk_up(&mut owed, Some(cid));
            }
        }
    }
    descendants
        .iter()
        .filter(|id| owed.contains(id.as_str()))
        .cloned()
        .collect()
}

/// Rejects any carried rekey not targeting a strict active descendant (`carriedRekeyAncestry.ts`).
pub(crate) fn assert_carried_rekeys_below(
    descendants: &[String],
    carried: &[Value],
) -> Result<(), HttpResponse> {
    if carried.iter().any(|item| {
        let cid = item.pointer("/event/objectId").and_then(Value::as_str);
        cid.is_none_or(|id| !descendants.iter().any(|d| d == id))
    }) {
        return Err(json_response(
            409,
            &json!({
                "code": "invalid_request",
                "error": "Carried container rekey is not below the rotated container",
            }),
        ));
    }
    Ok(())
}

/// Checks post-mutation carried-rekey parent-epoch pins against the owed closure
/// (`grantedPathCurrency.ts:289-307`).
pub(crate) fn check_owed_carried_rekeys(
    srv: &SimServer,
    descendants: &[String],
) -> Result<(), HttpResponse> {
    let required = required_carried_rekey_descendants(srv, descendants);
    let stranded = required.iter().any(|cid| {
        let parent_ep = srv
            .containers
            .get(cid)
            .and_then(|c| c.parent_id.as_deref())
            .and_then(|pid| srv.containers.get(pid))
            .map(|p| p.key_epoch_id.as_str());
        let pinned_parent = srv
            .projections
            .containers
            .get(cid)
            .and_then(|p| p.projection.get("containerKeks"))
            .and_then(Value::as_array)
            .and_then(|arr| arr.last())
            .and_then(|k| k.get("parentContainerKeyEpochId"))
            .and_then(Value::as_str);
        pinned_parent != parent_ep
    });
    if stranded {
        return Err(json_response(
            409,
            &json!({
                "code": "container_descendant_rekeys_required",
                "error": "descendant rekeys required",
                "requiredContainerIds": required,
            }),
        ));
    }
    Ok(())
}
