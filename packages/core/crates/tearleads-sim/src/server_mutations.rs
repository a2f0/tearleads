//! Verified client-initiated mutation route dispatcher and
//! `POST /containers/with-metadata-document` handler for [`SimServer`].

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};
use tearleads_core::keying::container::derive_organization_metadata_container_system_slot;
use tearleads_engine::sync::mutations::derive_container_manifest_from_state;

use crate::server_access::sync_container_direct_grants;
use crate::server_http::{audit_org_access, json_response};
use crate::server_mutations_containers::handle_container_mutation;
use crate::server_mutations_doc_create::{create_and_store_document, handle_create_document};
use crate::server_mutations_docs::handle_document_link_set;
use crate::server_mutations_proj::{
    build_kek_and_mutation_ack, build_updated_container_projection,
};
use crate::server_types::{SimServer, SimServerContainer};
use crate::server_verify::{require_container_access_and_head, verify_signed_access_event};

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
            device_id,
            authed_user,
            cid,
            action,
            query,
            &body,
            now_iso,
        ));
    }
    None
}

fn validate_create_parent(
    srv: &mut SimServer,
    authed_user: &str,
    org_id: &str,
    ctr_body: &Value,
    parent_id: Option<&str>,
) -> Result<(), HttpResponse> {
    let Some(pid) = parent_id else {
        let expected_slot = derive_organization_metadata_container_system_slot(org_id).ok();
        let is_metadata_root = expected_slot.is_some()
            && ctr_body.get("systemSlot").and_then(Value::as_str) == expected_slot.as_deref();
        if !is_metadata_root {
            return Err(json_response(
                400,
                &json!({
                    "code": "invalid_request",
                    "error": "container create requires a parent",
                }),
            ));
        }
        let rm = srv.org_read_models.get(org_id);
        let is_admin = rm.is_some_and(|rm| rm.is_org_admin(authed_user));
        if !is_admin {
            srv.audit.access_event_rejections = srv.audit.access_event_rejections.saturating_add(1);
            return Err(json_response(
                403,
                &json!({ "code": "forbidden", "error": "Forbidden" }),
            ));
        }
        // Match `assertOrganizationMetadataRoot` (`organizationMetadataRoot.ts:64-90`).
        let grants = ctr_body
            .get("directGrants")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let has_group_grant = |gid: &str, level: &str| {
            grants.iter().any(|g| {
                g.get("subjectType").and_then(Value::as_str) == Some("group")
                    && g.get("subjectId").and_then(Value::as_str) == Some(gid)
                    && g.get("accessLevel").and_then(Value::as_str) == Some(level)
            })
        };
        let valid_grants = rm
            .and_then(|rm| Some((rm.current_admins()?, rm.current_members()?)))
            .is_some_and(|(admins, members)| {
                grants.len() == 2
                    && has_group_grant(&admins.head.principal_id, "admin")
                    && has_group_grant(&members.head.principal_id, "read")
            });
        if !valid_grants {
            srv.audit.access_event_rejections = srv.audit.access_event_rejections.saturating_add(1);
            return Err(json_response(
                403,
                &json!({
                    "code": "forbidden",
                    "error": "Organization metadata requires only reserved Admins and Members grants on an independent root",
                }),
            ));
        }
        return Ok(());
    };
    let min_level = if ctr_body.get("systemSlot").and_then(Value::as_str).is_some() {
        "admin"
    } else {
        "write"
    };
    require_container_access_and_head(
        srv,
        pid,
        org_id,
        authed_user,
        Some(min_level),
        ctr_body.get("parentManifestHash").and_then(Value::as_str),
    )
}

fn derive_created_container_bundle(
    cid: &str,
    org_id: &str,
    event_hash: &str,
    ctr_req: &Value,
    now_iso: &str,
) -> Result<(String, Value, Value, Value, Value), HttpResponse> {
    let ctr_body = ctr_req.get("body").unwrap_or(&Value::Null);
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1,
        "containerId": cid,
        "organizationId": org_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": event_hash,
        "parentContainerId": ctr_body.get("parentContainerId").unwrap_or(&Value::Null),
        "parentManifestHash": ctr_body.get("parentManifestHash").unwrap_or(&Value::Null),
        "metadataDocumentId": ctr_body.get("metadataDocumentId").unwrap_or(&Value::Null),
        "systemSlot": ctr_body.get("systemSlot").cloned().unwrap_or(Value::Null),
        "containerKeyEpochId": ctr_body.get("containerKeyEpochId").unwrap_or(&Value::Null),
        "containerKeyPublicKey": ctr_body.get("containerKeyPublicKey").unwrap_or(&Value::Null),
        "directGrants": ctr_body.get("directGrants").unwrap_or(&Value::Null),
        "referencedPrincipalHeads": ctr_body.get("referencedPrincipalHeads").unwrap_or(&Value::Null),
        "referencedUserDeviceHeads": ctr_body.get("referencedUserDeviceHeads").unwrap_or(&Value::Null),
    }))
    .map_err(|e| json_response(400, &json!({ "code": "invalid_request", "error": e.to_string() })))?;
    if ctr_req.get("expectedManifestHash").and_then(Value::as_str)
        != Some(derived.manifest_hash.as_str())
    {
        return Err(json_response(
            400,
            &json!({ "code": "invalid_request", "error": "expectedManifestHash mismatch" }),
        ));
    }
    let full_ctr = json!({
        "event": {
            "body": ctr_body,
            "event": ctr_req.get("event").unwrap_or(&Value::Null),
            "eventHash": event_hash,
        },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let wraps = ctr_req
        .get("wraps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let (served_ctr, kek_level, ctr_ack) = build_kek_and_mutation_ack(
        cid,
        org_id,
        &full_ctr,
        ctr_req.get("keyEpoch").unwrap_or(&Value::Null),
        None,
        &wraps,
        &[],
        now_iso,
        now_iso,
    )?;
    let state = full_ctr.get("state").cloned().unwrap_or(Value::Null);
    Ok((derived.manifest_hash, served_ctr, kek_level, ctr_ack, state))
}

fn handle_create_container_with_metadata(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    req_body: &Value,
    now_iso: &str,
) -> HttpResponse {
    let ctr_req = req_body.get("container").unwrap_or(&Value::Null);
    let meta_req = req_body.get("metadataDocument").unwrap_or(&Value::Null);
    let ctr_ev = match verify_signed_access_event(
        srv,
        authed_user,
        "container",
        None,
        "container.create",
        ctr_req.get("event").unwrap_or(&Value::Null),
        ctr_req.get("body").unwrap_or(&Value::Null),
    ) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (cid, org_id) = (ctr_ev.object_id, ctr_ev.organization_id);
    audit_org_access(srv, device_id, &org_id);
    if srv.containers.contains_key(&cid) {
        return json_response(
            409,
            &json!({ "code": "container_manifest_already_exists", "error": "already exists" }),
        );
    }
    let ctr_body = ctr_req.get("body").unwrap_or(&Value::Null);
    let parent_id = ctr_body
        .get("parentContainerId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    if let Err(resp) =
        validate_create_parent(srv, authed_user, &org_id, ctr_body, parent_id.as_deref())
    {
        return resp;
    }
    let (manifest_hash, served_ctr, kek_level, ctr_ack, ctr_state) =
        match derive_created_container_bundle(&cid, &org_id, &ctr_ev.event_hash, ctr_req, now_iso) {
            Ok(res) => res,
            Err(resp) => return resp,
        };
    let meta_doc_id = ctr_body
        .get("metadataDocumentId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let key_epoch_id = ctr_body
        .get("containerKeyEpochId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    store_created_container(
        srv,
        &cid,
        &org_id,
        parent_id.as_deref(),
        &meta_doc_id,
        &manifest_hash,
        &key_epoch_id,
        served_ctr,
        kek_level,
        &ctr_state,
        now_iso,
    );
    let seed_updates = req_body
        .pointer("/initialMetadataSync/outgoingUpdates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let meta_ack = match create_and_store_document(
        srv,
        device_id,
        authed_user,
        meta_req,
        Some(&meta_doc_id),
        &seed_updates,
        now_iso,
    ) {
        Ok(ack) => ack,
        Err(resp) => {
            srv.containers.remove(&cid);
            srv.projections.containers.remove(&cid);
            srv.container_access_levels.remove(&cid);
            srv.container_group_grants.remove(&cid);
            srv.container_write_grants.remove(&cid);
            return resp;
        }
    };
    srv.touch_container(&cid, now_iso);
    srv.hint_container_mutation(
        &cid,
        "container.create",
        parent_id.as_deref(),
        None,
        now_iso,
        device_id,
    );
    json_response(
        200,
        &json!({ "container": ctr_ack, "metadataDocument": meta_ack }),
    )
}

#[allow(clippy::too_many_arguments)]
fn store_created_container(
    srv: &mut SimServer,
    cid: &str,
    org_id: &str,
    parent_id: Option<&str>,
    meta_doc_id: &str,
    manifest_hash: &str,
    key_epoch_id: &str,
    served_ctr: Value,
    kek_level: Value,
    state: &Value,
    now_iso: &str,
) {
    let projection = build_updated_container_projection(
        srv,
        cid,
        org_id,
        parent_id,
        meta_doc_id,
        manifest_hash,
        served_ctr,
        kek_level,
        None,
    );
    srv.containers.insert(
        cid.to_owned(),
        SimServerContainer {
            id: cid.to_owned(),
            organization_id: org_id.to_owned(),
            parent_id: parent_id.map(str::to_owned),
            system_slot: state
                .get("systemSlot")
                .and_then(Value::as_str)
                .map(str::to_owned),
            manifest_hash: manifest_hash.to_owned(),
            key_epoch_id: key_epoch_id.to_owned(),
            revoked: false,
            restoration_id: None,
            metadata_document_id: meta_doc_id.to_owned(),
            updated_at: now_iso.to_owned(),
            discovery_order: 0,
        },
    );
    srv.projections
        .containers
        .insert(cid.to_owned(), projection);
    sync_container_direct_grants(srv, cid, state, now_iso);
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

/// Validates carried `containerRekeys` on a rotation (`move`, `rekey`, `revoke`):
/// 1. Every carried rekey must target a strict active descendant (`carriedRekeyAncestry.ts`).
/// 2. Every owed descendant in `required_carried_rekey_descendants` must be covered
///    (`grantedPathCurrency.ts`).
pub(crate) fn validate_carried_rekeys(
    srv: &SimServer,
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
    let required = required_carried_rekey_descendants(srv, descendants);
    if !required.is_empty() {
        crate::server_mutations_proj::check_carried_rekey_coverage(&required, carried)?;
    }
    Ok(())
}
