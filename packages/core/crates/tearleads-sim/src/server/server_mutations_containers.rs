//! Verified client-initiated container mutation routes (`move`, `share`,
//! `rekey`, `revoke`, `recite`) for [`SimServer`].

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;

use crate::server_access::{
    collect_moved_container_user_access, record_move_access_loss_tombstones,
    sync_container_direct_grants, user_has_container_access,
};
use crate::server_http::{audit_org_access, json_response};
use crate::server_key_log::log_container_key;
use crate::server_mutations::{assert_carried_rekeys_below, check_owed_carried_rekeys};
use crate::server_mutations_proj::{
    build_kek_and_mutation_ack, build_manifest_history, build_updated_container_projection,
    derive_next_container_bundle, refresh_dependent_projections,
};
use crate::server_org_policy_routes::{
    attach_share_read_model_delta, validate_org_metadata_root_grants,
};
use crate::server_projections::{
    ContainerKekAckInput, ContainerMutationRequest, ContainerProjectionUpdate,
    ContainerStateCommit, ContainerTargetAuth, SimRequestActor, SimSignedProjection,
};
use crate::server_types::{SimServer, SimServerContainer};
use crate::server_verify::{
    require_container_access_and_head, require_org_and_manifest_head, verify_signed_access_event,
};

const CONTAINER_ACTION_EVENTS: [(&str, &str); 5] = [
    ("share", "container.grant"),
    ("move", "container.move"),
    ("rekey", "container.rekey"),
    ("revoke", "container.revoke"),
    ("recite", "container.recite"),
];

/// Handles `POST /containers/:id/{move,share,rekey,revoke,recite}` with signature,
/// access, staleness, cycle, and carried descendant-rekey enforcement.
pub(crate) fn handle_container_mutation(
    srv: &mut SimServer,
    req: &ContainerMutationRequest<'_>,
) -> HttpResponse {
    let ContainerMutationRequest {
        actor: SimRequestActor {
            device_id,
            authed_user,
        },
        container_id,
        action,
        query: _,
        req_body,
        now_iso,
    } = *req;
    let Some(event_type) = CONTAINER_ACTION_EVENTS
        .iter()
        .find_map(|(k, v)| (*k == action).then_some(*v))
    else {
        return json_response(404, &json!({ "code": "not_found", "error": "unknown op" }));
    };
    let is_rotation = matches!(action, "move" | "rekey" | "revoke");
    let descendants = if is_rotation {
        srv.active_descendants(container_id)
    } else {
        Vec::new()
    };
    let carried = req_body
        .get("containerRekeys")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !is_rotation && !carried.is_empty() {
        return json_response(400, &json!({ "error": "containerRekeys require rotation" }));
    }
    let prev_parent = srv
        .containers
        .get(container_id)
        .and_then(|c| c.parent_id.clone());
    let before_move_access = if action == "move" {
        collect_moved_container_user_access(srv, container_id)
    } else {
        Vec::new()
    };
    let snap = srv.snapshot_mutation_state();
    // Authorize and apply the target mutation FIRST so unauthorized or stale callers
    // receive 403 / container_mutation_state_stale without learning descendant IDs
    // (`packages/api/src/workflows/containers/mutations/index.ts:207-223`).
    let mut ack = match (|| -> Result<Value, HttpResponse> {
        let mut ack = apply_container_mutation_entry(
            srv,
            device_id,
            authed_user,
            Some(container_id),
            event_type,
            req_body,
            now_iso,
        )?;
        if is_rotation {
            assert_carried_rekeys_below(&descendants, &carried)?;
            let mut carried_acks = Vec::with_capacity(carried.len());
            for rekey_req in &carried {
                carried_acks.push(apply_container_mutation_entry(
                    srv,
                    device_id,
                    authed_user,
                    None,
                    "container.rekey",
                    rekey_req,
                    now_iso,
                )?);
            }
            check_owed_carried_rekeys(srv, &descendants)?;
            if let Some(obj) = ack.as_object_mut() {
                obj.insert("containerRekeys".to_owned(), Value::Array(carried_acks));
            }
        }
        Ok(ack)
    })() {
        Ok(ack) => ack,
        Err(resp) => {
            srv.restore_mutation_state(snap);
            return resp;
        }
    };

    if action == "move" {
        record_move_access_loss_tombstones(srv, &before_move_access, now_iso);
    }
    if action != "recite" {
        emit_mutation_hints(
            srv,
            req,
            event_type,
            prev_parent.as_deref(),
            &descendants,
            &mut ack,
        );
    }
    json_response(200, &ack)
}

fn emit_mutation_hints(
    srv: &mut SimServer,
    req: &ContainerMutationRequest<'_>,
    event_type: &str,
    prev_parent: Option<&str>,
    descendants: &[String],
    ack: &mut Value,
) {
    let ContainerMutationRequest {
        actor: SimRequestActor {
            device_id,
            authed_user,
        },
        container_id,
        action,
        query,
        req_body,
        now_iso,
    } = *req;
    let new_parent = srv
        .containers
        .get(container_id)
        .and_then(|c| c.parent_id.clone());
    if action == "move" {
        for inside in descendants {
            srv.touch_container(inside, now_iso);
        }
    }
    srv.hint_container_mutation(
        container_id,
        event_type,
        new_parent.as_deref(),
        (action == "move").then_some(prev_parent).flatten(),
        now_iso,
        device_id,
    );
    if matches!(action, "move" | "rekey" | "revoke") {
        let mut path_ids = vec![container_id.to_owned()];
        path_ids.extend_from_slice(descendants);
        srv.hint_container_path_changed(&path_ids, device_id);
    }
    if action == "share" {
        if req_body
            .pointer("/body/grant/subjectType")
            .and_then(Value::as_str)
            == Some("user")
            && let Some(uid) = req_body
                .pointer("/body/grant/subjectId")
                .and_then(Value::as_str)
        {
            srv.hint_shared_with_you(uid);
        }
        attach_share_read_model_delta(srv, authed_user, container_id, query, ack);
    }
}

pub(crate) fn load_and_authorize_target(
    srv: &mut SimServer,
    auth: &ContainerTargetAuth<'_>,
) -> Result<(SimServerContainer, SimSignedProjection), HttpResponse> {
    let ContainerTargetAuth {
        actor: SimRequestActor {
            device_id,
            authed_user,
        },
        cid,
        event_org_id,
        prev_hash,
        event_type,
        body,
    } = *auth;
    let Some(existing) = srv.containers.get(cid).cloned() else {
        return Err(json_response(
            404,
            &json!({ "code": "container_not_found", "error": "Container not found" }),
        ));
    };
    audit_org_access(srv, device_id, &existing.organization_id);
    if existing.revoked {
        srv.audit.access_event_rejections = srv.audit.access_event_rejections.saturating_add(1);
        return Err(json_response(
            403,
            &json!({ "code": "forbidden", "error": "Container is revoked" }),
        ));
    }
    require_org_and_manifest_head(
        srv,
        &existing.organization_id,
        event_org_id,
        &existing.manifest_hash,
        prev_hash,
        Some("container_mutation_state_stale"),
    )?;
    let min_access = if matches!(event_type, "container.rekey" | "container.recite") {
        "write"
    } else {
        "admin"
    };
    if !user_has_container_access(srv, cid, authed_user, min_access) {
        srv.audit.access_event_rejections = srv.audit.access_event_rejections.saturating_add(1);
        return Err(json_response(
            403,
            &json!({ "code": "forbidden", "error": "Forbidden" }),
        ));
    }
    if event_type == "container.move" {
        if existing.parent_id.is_none() {
            return Err(json_response(
                400,
                &json!({ "code": "invalid_request", "error": "Root container cannot be moved" }),
            ));
        }
        if existing.system_slot.is_some() {
            return Err(json_response(
                400,
                &json!({ "code": "invalid_request", "error": "System container cannot be moved" }),
            ));
        }
        validate_move_destination(srv, cid, &existing.organization_id, authed_user, body)?;
    }
    let prev_proj = srv
        .projections
        .containers
        .get(cid)
        .cloned()
        .ok_or_else(|| {
            json_response(
                404,
                &json!({ "code": "container_not_found", "error": "missing projection" }),
            )
        })?;
    Ok((existing, prev_proj))
}

/// Applies one verified container mutation request (`grant`/`move`/`rekey`/`revoke`)
/// and updates container rows, grants, and projections.
pub(crate) fn apply_container_mutation_entry(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    expected_cid: Option<&str>,
    event_type: &str,
    req_body: &Value,
    now_iso: &str,
) -> Result<Value, HttpResponse> {
    let event = req_body.get("event").unwrap_or(&Value::Null);
    let body = req_body.get("body").unwrap_or(&Value::Null);
    let verified = verify_signed_access_event(
        srv,
        authed_user,
        "container",
        expected_cid,
        event_type,
        event,
        body,
    )?;
    let cid = verified.object_id.as_str();
    let (existing, prev_proj) = load_and_authorize_target(
        srv,
        &ContainerTargetAuth {
            actor: SimRequestActor {
                device_id,
                authed_user,
            },
            cid,
            event_org_id: &verified.organization_id,
            prev_hash: verified.previous_manifest_hash.as_deref(),
            event_type,
            body,
        },
    )?;
    let prev_bundle = prev_proj
        .bundles
        .get(&existing.manifest_hash)
        .ok_or_else(|| {
            json_response(
                500,
                &json!({ "code": "internal", "error": "missing prev bundle" }),
            )
        })?;
    let prev_kek = prev_proj
        .projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .cloned()
        .unwrap_or(Value::Null);

    let full_bundle = derive_next_container_bundle(
        cid,
        &existing.organization_id,
        &verified.event_hash,
        &existing.manifest_hash,
        body,
        event,
        prev_bundle,
    )?;
    if let Some(want) = req_body.get("expectedManifestHash").and_then(Value::as_str)
        && full_bundle.get("manifestHash").and_then(Value::as_str) != Some(want)
    {
        return Err(json_response(
            400,
            &json!({ "code": "invalid_request", "error": "expectedManifestHash mismatch" }),
        ));
    }
    validate_org_metadata_root_grants(
        srv,
        &existing.organization_id,
        full_bundle.get("state").unwrap_or(&Value::Null),
    )?;
    commit_updated_container_state(
        srv,
        &existing,
        &prev_proj,
        &prev_kek,
        &ContainerStateCommit {
            full_bundle: &full_bundle,
            req_body,
            event_type,
            now_iso,
        },
    )
}

fn commit_updated_container_state(
    srv: &mut SimServer,
    existing: &SimServerContainer,
    prev_proj: &SimSignedProjection,
    prev_kek: &Value,
    commit: &ContainerStateCommit<'_>,
) -> Result<Value, HttpResponse> {
    let ContainerStateCommit {
        full_bundle,
        req_body,
        event_type,
        now_iso,
    } = *commit;
    let cid = existing.id.as_str();
    let is_recite = event_type == "container.recite";
    let key_epoch = req_body
        .get("keyEpoch")
        .filter(|v| !v.is_null())
        .or_else(|| prev_kek.get("keyEpoch"))
        .unwrap_or(&Value::Null);
    let keyring = req_body
        .get("keyring")
        .filter(|v| !v.is_null())
        .or_else(|| prev_kek.get("keyring").filter(|v| !v.is_null()));
    let wraps = if is_recite {
        prev_kek
            .get("wraps")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    } else {
        req_body
            .get("wraps")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let history = build_manifest_history(
        &existing.manifest_hash,
        prev_proj,
        prev_kek,
        event_type == "container.move",
    );
    let (served, kek_level, mut ack) = build_kek_and_mutation_ack(&ContainerKekAckInput {
        container_id: cid,
        org_id: &existing.organization_id,
        full_bundle,
        key_epoch,
        keyring,
        wraps: &wraps,
        manifest_history: &history,
        timestamps: ("2026-04-01T00:00:00.000Z", now_iso),
    })?;
    if is_recite && let Some(obj) = ack.as_object_mut() {
        obj.remove("containerKek");
    }

    let next_hash = full_bundle
        .get("manifestHash")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let state = full_bundle.get("state").unwrap_or(&Value::Null);
    let next_parent = state
        .get("parentContainerId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let next_ep_id = key_epoch
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(&existing.key_epoch_id)
        .to_owned();
    // A seeded folder has no log until its first change.
    log_container_key(srv, cid, prev_kek, None);
    log_container_key(srv, cid, &kek_level, req_body.get("predecessorBridge"));
    let next_proj = build_updated_container_projection(
        srv,
        ContainerProjectionUpdate {
            cid,
            org_id: &existing.organization_id,
            parent_id: next_parent.as_deref(),
            metadata_doc_id: &existing.metadata_document_id,
            next_hash: &next_hash,
            served,
            kek_level,
            prev_proj: Some(prev_proj),
        },
    );
    if let Some(c) = srv.containers.get_mut(cid) {
        c.parent_id = next_parent;
        c.manifest_hash.clone_from(&next_hash);
        c.key_epoch_id = next_ep_id;
    }
    srv.projections.containers.insert(cid.to_owned(), next_proj);
    sync_container_direct_grants(srv, cid, state, now_iso);
    refresh_dependent_projections(srv, cid);
    srv.touch_container(cid, now_iso);
    Ok(ack)
}

fn validate_move_destination(
    srv: &mut SimServer,
    container_id: &str,
    org_id: &str,
    authed_user: &str,
    body: &Value,
) -> Result<(), HttpResponse> {
    let Some(dest_id) = body.get("parentContainerId").and_then(Value::as_str) else {
        return Err(json_response(
            400,
            &json!({ "code": "invalid_request", "error": "move requires parentContainerId" }),
        ));
    };
    require_container_access_and_head(
        srv,
        dest_id,
        org_id,
        authed_user,
        Some("write"),
        body.get("parentManifestHash").and_then(Value::as_str),
        false,
    )?;
    let mut cur = Some(dest_id);
    for _ in 0..64 {
        let Some(cid) = cur else { break };
        if cid == container_id {
            return Err(json_response(
                409,
                &json!({ "code": "container_cycle", "error": "cannot move into descendant" }),
            ));
        }
        cur = srv.containers.get(cid).and_then(|c| c.parent_id.as_deref());
    }
    Ok(())
}
