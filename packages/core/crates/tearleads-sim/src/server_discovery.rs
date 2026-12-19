//! Container and document discovery lanes of the simulated API, with the
//! watermarks, page limits, `idsOnly` and `headsOnly` answers the real lanes
//! give (`packages/api/src/services/containers/`).
//!
//! Like the real API, every change republishes its row at the next discovery
//! order, and a lane lists the rows after the watermark it was given. A
//! watermark that names another lane reads as none, which lists from the start.
//! A lane without rows answers the watermark it was given, readable or not.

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

fn lanes_of(req: &HttpRequest) -> Vec<Value> {
    serde_json::from_slice::<Value>(&req.body)
        .ok()
        .and_then(|body| body.get("lanes").and_then(Value::as_array).cloned())
        .unwrap_or_default()
}

pub(crate) fn handle_parent_lanes(
    srv: &mut SimServer,
    device_id: &str,
    req: &HttpRequest,
) -> HttpResponse {
    let mut results = Vec::new();
    for lane in lanes_of(req) {
        let lane_id = lane.get("laneId").and_then(Value::as_str).unwrap_or("");
        let parent_id = lane.get("parentId").and_then(Value::as_str);
        let ids_only = lane.get("idsOnly").and_then(Value::as_bool) == Some(true);
        if let Some(org) = parent_id
            .and_then(|id| srv.containers.get(id))
            .map(|parent| parent.organization_id.clone())
        {
            audit_org_access(srv, device_id, &org);
        }
        let replay = srv.faults.dishonest_replay_revoked_containers;
        let rows = srv
            .containers
            .values()
            .filter(|container| container.parent_id.as_deref() == parent_id)
            .filter_map(|container| container_row(srv, container, ids_only))
            .collect();
        let scope = format!("{}:{}", if ids_only { "ids" } else { "tree" }, {
            parent_id.unwrap_or_default()
        });
        let page = page_of(&scope, &lane, rows, replay);
        results.push(if ids_only {
            json!({
                "laneId": lane_id,
                "idsPage": {
                    "items": page.items,
                    "hasMore": page.has_more,
                    "nextWatermark": page.next_watermark,
                },
            })
        } else {
            json!({
                "laneId": lane_id,
                "page": {
                    "items": page.items,
                    "tombstones": page.tombstones,
                    "hasMore": page.has_more,
                    "nextWatermark": page.next_watermark,
                },
            })
        });
    }
    json_response(200, &json!({ "results": results }))
}

fn container_row(srv: &SimServer, c: &SimServerContainer, ids_only: bool) -> Option<LaneRow> {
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
            "effectiveAccessLevel": "admin",
            "systemSlot": Value::Null,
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
            "systemSlot": Value::Null,
            "metadataDocumentId": c.metadata_document_id,
            "metadataUpdateCount": metadata_updates,
            "hasChildContainers": has_children,
            "effectiveAccessLevel": "admin",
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

pub(crate) fn handle_document_lanes(
    srv: &mut SimServer,
    device_id: &str,
    req: &HttpRequest,
) -> HttpResponse {
    let mut results = Vec::new();
    for lane in lanes_of(req) {
        let lane_id = lane.get("laneId").and_then(Value::as_str).unwrap_or("");
        let container_id = lane.get("containerId").and_then(Value::as_str);
        let Some(container) = container_id.and_then(|id| srv.containers.get(id)).cloned() else {
            results.push(json!({
                "laneId": lane_id,
                "failure": {
                    "status": 404,
                    "code": "container_not_found",
                    "error": "Container not found",
                },
            }));
            continue;
        };
        if container.revoked && !srv.faults.dishonest_replay_revoked_containers {
            results.push(json!({
                "laneId": lane_id,
                "failure": { "status": 403, "error": "Forbidden" },
            }));
            continue;
        }
        audit_org_access(srv, device_id, &container.organization_id);
        let heads_only = lane.get("headsOnly").and_then(Value::as_bool) == Some(true);
        let replay = srv.faults.dishonest_relist_purged_docs;
        let rows = srv
            .documents
            .values()
            .filter(|document| document.linked_container_ids.contains(&container.id))
            // Folder names travel through the container tree, not this lane.
            .filter(|document| !srv.is_metadata_document(&document.id))
            .filter(|document| document.purge_proof.is_none() || replay)
            .map(|document| document_row(document, heads_only))
            .collect();
        // Heads list every document, so they share no position with the rows.
        let kind = if heads_only { "heads" } else { "documents" };
        let page = page_of(&format!("{kind}:{}", container.id), &lane, rows, replay);
        let mut body = json!({
            "items": [],
            "tombstones": page.tombstones,
            "hasMore": page.has_more,
            "nextWatermark": page.next_watermark,
        });
        if let Some(fields) = body.as_object_mut() {
            let listed = if heads_only { "heads" } else { "items" };
            fields.insert(listed.to_owned(), Value::Array(page.items));
        }
        results.push(json!({ "laneId": lane_id, "page": body }));
    }
    json_response(200, &json!({ "results": results }))
}

fn document_row(document: &SimServerDocument, heads_only: bool) -> LaneRow {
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
            "effectiveAccessLevel": "write",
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
