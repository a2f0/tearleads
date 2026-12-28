//! Container and document discovery lanes of the simulated API, with the
//! watermarks, page limits, `idsOnly` and `headsOnly` answers the real lanes
//! give (`packages/api/src/services/containers/`).
//!
//! Like the real API, every change republishes its row at the next discovery
//! order, and a lane lists the rows after the watermark it was given. A
//! watermark that names another lane reads as none, which lists from the start.
//! A lane without rows answers the watermark it was given, readable or not. The
//! short forms of a lane select the same rows, so they share its watermark.

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};

use crate::server_http::{audit_org_access, json_response};
use crate::server_types::{SimServer, SimServerContainer, SimServerDocument};

/// Rows a lane lists when its request names no limit.
const DEFAULT_LANE_LIMIT: usize = 100;
/// Most rows one lane may list.
const MAX_LANE_LIMIT: usize = 500;

struct LaneRow {
    order: u64,
    id: String,
    updated_at: String,
    content: RowContent,
}

enum RowContent {
    Item(Value),
    Tombstone(Value),
}

struct LanePage {
    items: Vec<Value>,
    tombstones: Vec<Value>,
    has_more: bool,
    next_watermark: Value,
}

fn read_watermark(scope: &str, lane: &Value) -> Option<(u64, String)> {
    let token = lane.get("watermark")?.get("id")?.as_str()?;
    let position = token.strip_prefix("s1/")?.strip_prefix(scope)?;
    let (order, id) = position.strip_prefix('/')?.split_once('/')?;
    Some((order.parse().ok()?, id.to_owned()))
}

fn page_of(scope: &str, lane: &Value, mut rows: Vec<LaneRow>, replay: bool) -> LanePage {
    let limit = lane
        .get("limit")
        .and_then(Value::as_u64)
        .and_then(|limit| usize::try_from(limit).ok())
        .unwrap_or(DEFAULT_LANE_LIMIT)
        .clamp(1, MAX_LANE_LIMIT);
    if let Some(after) = read_watermark(scope, lane).filter(|_| !replay) {
        rows.retain(|row| (row.order, &row.id) > (after.0, &after.1));
    }
    rows.sort_by(|a, b| (a.order, &a.id).cmp(&(b.order, &b.id)));
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let next_watermark = rows.last().map_or_else(
        || lane.get("watermark").cloned().unwrap_or(Value::Null),
        |row| {
            json!({
                "id": format!("s1/{scope}/{}/{}", row.order, row.id),
                "updatedAt": row.updated_at,
            })
        },
    );
    let mut page = LanePage {
        items: Vec::new(),
        tombstones: Vec::new(),
        has_more,
        next_watermark,
    };
    for row in rows {
        match row.content {
            RowContent::Item(item) => page.items.push(item),
            RowContent::Tombstone(tombstone) => page.tombstones.push(tombstone),
        }
    }
    page
}

/// Answers each lane of a request with the page or failure `answer` gives.
pub(crate) fn handle_lanes(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    req: &HttpRequest,
    answer: fn(&mut SimServer, &str, &str, &Value) -> Value,
) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let lanes = body.get("lanes").and_then(Value::as_array);
    let mut results = Vec::new();
    for lane in lanes.into_iter().flatten() {
        let mut result = answer(srv, device_id, authed_user, lane);
        if let Some(fields) = result.as_object_mut() {
            let lane_id = lane.get("laneId").cloned().unwrap_or(Value::Null);
            fields.insert("laneId".to_owned(), lane_id);
        }
        results.push(result);
    }
    json_response(200, &json!({ "results": results }))
}

/// One lane of `POST /containers/parent-lanes/query`.
pub(crate) fn parent_lane(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    lane: &Value,
) -> Value {
    let parent_id = lane.get("parentId").and_then(Value::as_str);
    let ids_only = lane.get("idsOnly").and_then(Value::as_bool) == Some(true);
    if let Some(pid) = parent_id
        && let Some(parent) = srv.containers.get(pid)
    {
        let org = parent.organization_id.clone();
        audit_org_access(srv, device_id, &org);
        if srv.has_tracked_container_grants()
            && srv.effective_container_access(pid, authed_user).is_none()
        {
            return json!({ "failure": { "status": 403, "error": "Forbidden" } });
        }
    }
    let replay = srv.faults.dishonest_replay_revoked_containers;
    let tracked = srv.has_tracked_container_grants();
    let mut rows: Vec<LaneRow> = srv
        .containers
        .values()
        .filter(|container| match parent_id {
            None => {
                if !tracked {
                    return container.parent_id.is_none();
                }
                let access = srv.effective_container_access(&container.id, authed_user);
                if container.revoked && !replay {
                    return container.parent_id.is_none();
                }
                access.is_some()
                    && container.parent_id.as_deref().is_none_or(|pid| {
                        srv.effective_container_access(pid, authed_user).is_none()
                    })
            }
            Some(pid) => container.parent_id.as_deref() == Some(pid),
        })
        .filter_map(|container| container_row(srv, container, authed_user, ids_only))
        .collect();
    if !ids_only && tracked && !replay {
        for ((uid, cid), (order, updated_at, lost_from_parent)) in &srv.revoked_user_containers {
            if uid == authed_user
                && parent_id == lost_from_parent.as_deref()
                && srv.effective_container_access(cid, authed_user).is_none()
                && let Some(c) = srv.containers.get(cid)
            {
                let tombstone_parent = lost_from_parent.as_deref().or(c.parent_id.as_deref());
                rows.push(LaneRow {
                    order: *order,
                    id: cid.clone(),
                    updated_at: updated_at.clone(),
                    content: RowContent::Tombstone(json!({
                        "containerId": cid,
                        "parentId": tombstone_parent,
                        "reason": "access_revoked",
                        "updatedAt": updated_at,
                    })),
                });
            }
        }
    }
    let scope = format!("tree:{}", parent_id.unwrap_or_default());
    let page = page_of(&scope, lane, rows, replay);
    if ids_only {
        return json!({
            "idsPage": {
                "items": page.items,
                "hasMore": page.has_more,
                "nextWatermark": page.next_watermark,
            },
        });
    }
    json!({
        "page": {
            "items": page.items,
            "tombstones": page.tombstones,
            "hasMore": page.has_more,
            "nextWatermark": page.next_watermark,
        },
    })
}

fn container_row(
    srv: &SimServer,
    c: &SimServerContainer,
    authed_user: &str,
    ids_only: bool,
) -> Option<LaneRow> {
    let effective_level = srv
        .effective_container_access(&c.id, authed_user)
        .unwrap_or("admin");
    let content = if c.revoked && !srv.faults.dishonest_replay_revoked_containers {
        if ids_only {
            return None;
        }
        RowContent::Tombstone(json!({
            "containerId": c.id,
            "parentId": c.parent_id,
            "reason": "access_revoked",
            "updatedAt": c.updated_at,
        }))
    } else if ids_only {
        RowContent::Item(json!({
            "id": c.id,
            "organizationId": c.organization_id,
            "parentId": c.parent_id,
            "effectiveAccessLevel": effective_level,
            "systemSlot": c.system_slot,
        }))
    } else {
        let has_children = srv
            .containers
            .values()
            .any(|child| !child.revoked && child.parent_id.as_deref() == Some(c.id.as_str()));
        let metadata_updates = srv
            .documents
            .get(&c.metadata_document_id)
            .map_or(0, |document| document.updates.len());
        RowContent::Item(json!({
            "id": c.id,
            "organizationId": c.organization_id,
            "parentId": c.parent_id,
            "systemSlot": c.system_slot,
            "metadataDocumentId": c.metadata_document_id,
            "metadataUpdateCount": metadata_updates,
            "hasChildContainers": has_children,
            "effectiveAccessLevel": effective_level,
            "restorationId": c.restoration_id,
            "createdAt": "2026-04-01T00:00:00.000Z",
            "updatedAt": c.updated_at,
        }))
    };
    Some(LaneRow {
        order: c.discovery_order,
        id: c.id.clone(),
        updated_at: c.updated_at.clone(),
        content,
    })
}

/// One lane of `POST /containers/documents/query`.
pub(crate) fn document_lane(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    lane: &Value,
) -> Value {
    let container_id = lane.get("containerId").and_then(Value::as_str);
    let Some(container) = container_id.and_then(|id| srv.containers.get(id)).cloned() else {
        return json!({
            "failure": {
                "status": 404,
                "code": "container_not_found",
                "error": "Container not found",
            },
        });
    };
    if container.revoked && !srv.faults.dishonest_replay_revoked_containers {
        return json!({ "failure": { "status": 403, "error": "Forbidden" } });
    }
    let Some(effective_level) = srv.effective_container_access(&container.id, authed_user) else {
        return json!({ "failure": { "status": 403, "error": "Forbidden" } });
    };
    audit_org_access(srv, device_id, &container.organization_id);
    let heads_only = lane.get("headsOnly").and_then(Value::as_bool) == Some(true);
    let replay = srv.faults.dishonest_relist_purged_docs;
    let mut rows: Vec<LaneRow> = srv
        .documents
        .values()
        .filter(|document| document.linked_container_ids.contains(&container.id))
        // Folder names travel through the container tree, not this lane.
        .filter(|document| !srv.is_metadata_document(&document.id))
        .filter(|document| document.purge_proof.is_none() || replay)
        .map(|document| document_row(document, effective_level, heads_only))
        .collect();
    if !heads_only && let Some(tombs) = srv.document_unlink_tombstones.get(&container.id) {
        for (doc_id, (order, updated_at)) in tombs {
            let still_linked = srv
                .documents
                .get(doc_id)
                .is_some_and(|d| d.linked_container_ids.contains(&container.id));
            if !still_linked {
                rows.push(LaneRow {
                    order: *order,
                    id: doc_id.clone(),
                    updated_at: updated_at.clone(),
                    content: RowContent::Tombstone(json!({
                        "containerId": container.id,
                        "documentId": doc_id,
                        "updatedAt": updated_at,
                    })),
                });
            }
        }
    }
    let page = page_of(&format!("documents:{}", container.id), lane, rows, replay);
    let mut listed = json!({
        "items": [],
        "tombstones": page.tombstones,
        "hasMore": page.has_more,
        "nextWatermark": page.next_watermark,
    });
    if let Some(fields) = listed.as_object_mut() {
        let kind = if heads_only { "heads" } else { "items" };
        fields.insert(kind.to_owned(), Value::Array(page.items));
    }
    json!({ "page": listed })
}

fn document_row(document: &SimServerDocument, effective_level: &str, heads_only: bool) -> LaneRow {
    let item = if heads_only {
        json!({
            "id": document.id,
            "currentAccessEpoch": document.access_epoch,
            "currentAccessStateHash": document.manifest_hash,
            "updateCount": document.updates.len(),
        })
    } else {
        json!({
            "id": document.id,
            "currentAccessEpoch": document.access_epoch,
            "currentAccessStateHash": document.manifest_hash,
            "effectiveAccessLevel": effective_level,
            "linkedContainerIds": document.linked_container_ids,
            "updateCount": document.updates.len(),
            "createdAt": "2026-04-01T00:00:00.000Z",
            "updatedAt": document.updated_at,
        })
    };
    LaneRow {
        order: document.discovery_order,
        id: document.id.clone(),
        updated_at: document.updated_at.clone(),
        content: RowContent::Item(item),
    }
}
