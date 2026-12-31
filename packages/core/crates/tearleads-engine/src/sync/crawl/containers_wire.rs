//! Batched HTTP queries and response parsers for
//! `POST /containers/parent-lanes/query` and `POST /containers/documents/query`.

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::repos::containers::TombstoneReason;
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
pub use crate::sync::crawl::containers_types::{
    ContainerDocumentHeadWire, ContainerDocumentLaneRequest, ContainerDocumentLaneResult,
    ContainerDocumentSummaryWire, ContainerDocumentTombstoneWire, ContainerLaneFailure,
    ContainerParentIdItemWire, ContainerParentLaneRequest, ContainerParentLaneResult,
    ContainerSummaryWire, ContainerTombstoneWire, DEFAULT_CONTAINER_READ_LANE_LIMIT,
    MAX_CONTAINER_READ_BATCH_LIMIT, MAX_CONTAINER_READ_LANES, SyncWatermarkWire,
};
use crate::sync::crawl::places::restore_parse::parse_watermark_opt;
use crate::sync::transport::http::SyncHttpClient;

/// Queries `POST /containers/parent-lanes/query`, enforcing lane count, batch
/// limit sum, unique lane IDs, and `idsOnly` response shape invariants.
///
/// # Errors
/// Returns [`SyncError`] on invalid request, HTTP error, or malformed response.
pub fn query_container_parent_lanes<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    lanes: &[ContainerParentLaneRequest],
) -> Result<Vec<ContainerParentLaneResult>, SyncError> {
    validate_lane_batch_bounds(lanes.len(), lanes.iter().map(|l| l.limit))?;
    let mut req_lanes = Vec::with_capacity(lanes.len());
    let mut ids_only_by_lane: StringSet = StringSet::new();
    let mut seen_req: StringSet = StringSet::new();
    for lane in lanes {
        if lane.lane_id.is_empty() || !seen_req.insert(lane.lane_id.clone()) {
            return Err(SyncError::protocol(
                "parent lane request has empty or duplicate laneId",
            ));
        }
        if lane.ids_only {
            if lane.parent_id.is_some() {
                return Err(SyncError::protocol(
                    "idsOnly is only valid on the root parent lane",
                ));
            }
            ids_only_by_lane.insert(lane.lane_id.clone());
        }
        let mut obj = Map::new();
        obj.insert("laneId".to_owned(), Value::String(lane.lane_id.clone()));
        obj.insert(
            "parentId".to_owned(),
            lane.parent_id
                .as_ref()
                .map_or(Value::Null, |p| Value::String(p.clone())),
        );
        insert_lane_paging(&mut obj, lane.watermark.as_ref(), lane.limit);
        if lane.ids_only {
            obj.insert("idsOnly".to_owned(), Value::Bool(true));
        }
        req_lanes.push(Value::Object(obj));
    }

    let resp = client.post_json(
        "/containers/parent-lanes/query",
        Some(&crate::json_obj! { "lanes": req_lanes }),
        true,
    )?;
    let results = resp
        .get("results")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_CONTAINER_READ_LANES)
        .ok_or_else(|| SyncError::protocol("parent-lanes response missing results"))?;
    let mut seen_resp = StringSet::new();
    let mut out = Vec::with_capacity(results.len());
    for entry in results {
        let lane_id = req_str(entry, "laneId", "parent-lane result")?.to_owned();
        if !seen_req.contains(lane_id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "unexpected laneId in parent-lanes response: {lane_id}"
            )));
        }
        if !seen_resp.insert(lane_id.clone()) {
            return Err(SyncError::Protocol(format!(
                "duplicate laneId in parent-lanes response: {lane_id}"
            )));
        }
        if let Some(fail) = entry.get("failure") {
            out.push(ContainerParentLaneResult::Failure {
                lane_id,
                failure: parse_lane_failure(fail)?,
            });
        } else if let Some(ids_page) = entry.get("idsPage") {
            if !ids_only_by_lane.contains(lane_id.as_str()) {
                return Err(SyncError::protocol(
                    "received idsPage for non-idsOnly parent lane",
                ));
            }
            out.push(parse_parent_ids_page(lane_id, ids_page)?);
        } else if let Some(page) = entry.get("page") {
            if ids_only_by_lane.contains(lane_id.as_str()) {
                return Err(SyncError::protocol(
                    "received full page for idsOnly parent lane",
                ));
            }
            out.push(parse_parent_full_page(lane_id, page)?);
        } else {
            return Err(SyncError::protocol(
                "parent-lane result missing page, idsPage, and failure",
            ));
        }
    }
    if seen_resp.len() != seen_req.len() {
        return Err(SyncError::protocol(
            "parent-lanes response omitted one or more requested lanes",
        ));
    }
    Ok(out)
}

/// Queries `POST /containers/documents/query`, enforcing lane bounds, unique
/// lane IDs, and `headsOnly` response shape invariants.
///
/// # Errors
/// Returns [`SyncError`] on invalid request, HTTP error, or malformed response.
pub fn query_container_document_lanes<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    lanes: &[ContainerDocumentLaneRequest],
    after_parent_page: Option<(Option<&str>, &SyncWatermarkWire)>,
) -> Result<Vec<ContainerDocumentLaneResult>, SyncError> {
    validate_lane_batch_bounds(lanes.len(), lanes.iter().map(|l| l.limit))?;
    let mut req_lanes = Vec::with_capacity(lanes.len());
    let mut heads_only_lanes: StringSet = StringSet::new();
    let mut seen_req: StringSet = StringSet::new();
    let mut seen_containers: StringSet = StringSet::new();
    for lane in lanes {
        if lane.lane_id.is_empty() || !seen_req.insert(lane.lane_id.clone()) {
            return Err(SyncError::protocol(
                "document lane request has empty or duplicate laneId",
            ));
        }
        if lane.container_id.is_empty() || !seen_containers.insert(lane.container_id.clone()) {
            return Err(SyncError::protocol(
                "document lane request has empty or duplicate containerId",
            ));
        }
        if lane.heads_only {
            heads_only_lanes.insert(lane.lane_id.clone());
        }
        let mut obj = Map::new();
        obj.insert("laneId".to_owned(), Value::String(lane.lane_id.clone()));
        obj.insert(
            "containerId".to_owned(),
            Value::String(lane.container_id.clone()),
        );
        insert_lane_paging(&mut obj, lane.watermark.as_ref(), lane.limit);
        if lane.heads_only {
            obj.insert("headsOnly".to_owned(), Value::Bool(true));
        }
        req_lanes.push(Value::Object(obj));
    }
    let mut body = Map::new();
    body.insert("lanes".to_owned(), Value::Array(req_lanes));
    if let Some((parent_id, wm)) = after_parent_page {
        body.insert(
            "afterParentPage".to_owned(),
            crate::json_obj! { "parentId": parent_id, "watermark": wm.to_json() },
        );
    }

    let resp = client.post_json(
        "/containers/documents/query",
        Some(&Value::Object(body)),
        true,
    )?;
    let results = resp
        .get("results")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_CONTAINER_READ_LANES)
        .ok_or_else(|| SyncError::protocol("document-lanes response missing results"))?;
    let mut seen_resp = StringSet::new();
    let mut out = Vec::with_capacity(results.len());
    for entry in results {
        let lane_id = req_str(entry, "laneId", "document-lane result")?.to_owned();
        if !seen_req.contains(lane_id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "unexpected laneId in document-lanes response: {lane_id}"
            )));
        }
        if !seen_resp.insert(lane_id.clone()) {
            return Err(SyncError::Protocol(format!(
                "duplicate laneId in document-lanes response: {lane_id}"
            )));
        }
        if let Some(fail) = entry.get("failure") {
            out.push(ContainerDocumentLaneResult::Failure {
                lane_id,
                failure: parse_lane_failure(fail)?,
            });
        } else if let Some(page) = entry.get("page") {
            let is_heads = heads_only_lanes.contains(lane_id.as_str());
            out.push(parse_document_page(lane_id, page, is_heads)?);
        } else {
            return Err(SyncError::protocol(
                "document-lane result missing page and failure",
            ));
        }
    }
    if seen_resp.len() != seen_req.len() {
        return Err(SyncError::protocol(
            "document-lanes response omitted one or more requested lanes",
        ));
    }
    Ok(out)
}

fn validate_lane_batch_bounds(
    count: usize,
    limits: impl Iterator<Item = Option<u32>>,
) -> Result<(), SyncError> {
    if count == 0 || count > MAX_CONTAINER_READ_LANES {
        return Err(SyncError::Protocol(format!(
            "lane batch count must be 1..={MAX_CONTAINER_READ_LANES}"
        )));
    }
    let mut total = 0_u32;
    for lim in limits {
        let effective = lim.unwrap_or(DEFAULT_CONTAINER_READ_LANE_LIMIT);
        if effective == 0 || effective > MAX_CONTAINER_READ_BATCH_LIMIT {
            return Err(SyncError::Protocol(format!(
                "lane limit must be 1..={MAX_CONTAINER_READ_BATCH_LIMIT}"
            )));
        }
        total = total.saturating_add(effective);
    }
    if total > MAX_CONTAINER_READ_BATCH_LIMIT {
        return Err(SyncError::Protocol(format!(
            "batch lane limit total ({total}) exceeds {MAX_CONTAINER_READ_BATCH_LIMIT}"
        )));
    }
    Ok(())
}

fn parse_lane_failure(val: &Value) -> Result<ContainerLaneFailure, SyncError> {
    let status_u64 = val
        .get("status")
        .and_then(Value::as_u64)
        .filter(|s| matches!(s, 403 | 404 | 409))
        .ok_or_else(|| SyncError::protocol("lane failure has invalid status"))?;
    let status = u16::try_from(status_u64)
        .map_err(|_| SyncError::protocol("lane failure status overflow"))?;
    let error = req_str(val, "error", "lane failure")?.to_owned();
    let code = val.get("code").and_then(Value::as_str).map(str::to_owned);
    Ok(ContainerLaneFailure {
        status,
        code,
        error,
    })
}

fn parse_parent_ids_page(
    lane_id: String,
    page: &Value,
) -> Result<ContainerParentLaneResult, SyncError> {
    let raw_items = page
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("idsPage missing items"))?;
    let mut items = Vec::with_capacity(raw_items.len());
    for item in raw_items {
        items.push(ContainerParentIdItemWire {
            id: req_str(item, "id", "idsPage item")?.to_owned(),
            organization_id: req_str(item, "organizationId", "idsPage item")?.to_owned(),
            parent_id: opt_str(item, "parentId")?,
            effective_access_level: req_str(item, "effectiveAccessLevel", "idsPage item")?
                .to_owned(),
            system_slot: opt_str(item, "systemSlot")?,
        });
    }
    Ok(ContainerParentLaneResult::IdsPage {
        lane_id,
        items,
        has_more: req_bool(page, "hasMore", "idsPage")?,
        next_watermark: parse_watermark_opt(page.get("nextWatermark"), "idsPage")?,
    })
}

pub(in crate::sync) fn parse_container_summary(
    item: &Value,
) -> Result<ContainerSummaryWire, SyncError> {
    Ok(ContainerSummaryWire {
        id: req_str(item, "id", "container summary")?.to_owned(),
        organization_id: req_str(item, "organizationId", "container summary")?.to_owned(),
        parent_id: opt_str(item, "parentId")?,
        effective_access_level: req_str(item, "effectiveAccessLevel", "container summary")?
            .to_owned(),
        metadata_document_id: req_str(item, "metadataDocumentId", "container summary")?.to_owned(),
        system_slot: opt_str(item, "systemSlot")?,
        // Conservative default so older servers without this flag still crawl children.
        has_child_containers: item
            .get("hasChildContainers")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        metadata_update_count: item
            .get("metadataUpdateCount")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(0),
        created_at: req_str(item, "createdAt", "container summary")?.to_owned(),
        updated_at: req_str(item, "updatedAt", "container summary")?.to_owned(),
    })
}

fn parse_parent_full_page(
    lane_id: String,
    page: &Value,
) -> Result<ContainerParentLaneResult, SyncError> {
    let raw_items = page
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("parent page missing items"))?;
    let items = raw_items
        .iter()
        .map(parse_container_summary)
        .collect::<Result<Vec<_>, _>>()?;
    let raw_tombs = page
        .get("tombstones")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("parent page missing tombstones"))?;
    let mut tombstones = Vec::with_capacity(raw_tombs.len());
    for tomb in raw_tombs {
        let raw_reason = req_str(tomb, "reason", "container tombstone")?;
        let reason = TombstoneReason::parse(raw_reason).ok_or_else(|| {
            SyncError::Protocol(format!("unknown container tombstone reason: {raw_reason}"))
        })?;
        tombstones.push(ContainerTombstoneWire {
            container_id: req_str(tomb, "containerId", "container tombstone")?.to_owned(),
            parent_id: opt_str(tomb, "parentId")?,
            reason,
            updated_at: req_str(tomb, "updatedAt", "container tombstone")?.to_owned(),
        });
    }
    Ok(ContainerParentLaneResult::Page {
        lane_id,
        items,
        tombstones,
        has_more: req_bool(page, "hasMore", "parent page")?,
        next_watermark: parse_watermark_opt(page.get("nextWatermark"), "parent page")?,
    })
}

fn parse_document_page(
    lane_id: String,
    page: &Value,
    expect_heads_only: bool,
) -> Result<ContainerDocumentLaneResult, SyncError> {
    let raw_items = page
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("document lane page missing items"))?;
    let raw_heads = page.get("heads");
    if expect_heads_only && (!raw_items.is_empty() || raw_heads.is_none()) {
        return Err(SyncError::protocol(
            "headsOnly document lane must return heads and empty items",
        ));
    }
    if !expect_heads_only && raw_heads.is_some() {
        return Err(SyncError::protocol(
            "non-headsOnly document lane must not return heads",
        ));
    }
    let mut items = Vec::with_capacity(raw_items.len());
    for item in raw_items {
        let linked = item
            .get("linkedContainerIds")
            .and_then(Value::as_array)
            .ok_or_else(|| SyncError::protocol("doc summary missing linkedContainerIds"))?
            .iter()
            .map(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| SyncError::protocol("linkedContainerIds entry must be string"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        items.push(ContainerDocumentSummaryWire {
            id: req_str(item, "id", "doc summary")?.to_owned(),
            current_access_epoch: req_positive_i64(item, "currentAccessEpoch", "doc summary")?,
            current_access_state_hash: req_str(item, "currentAccessStateHash", "doc summary")?
                .to_owned(),
            effective_access_level: req_str(item, "effectiveAccessLevel", "doc summary")?
                .to_owned(),
            linked_container_ids: linked,
            update_count: req_non_negative_i64(item, "updateCount", "doc summary")?,
            has_missing_blob_bytes: item
                .get("hasMissingBlobBytes")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            created_at: req_str(item, "createdAt", "doc summary")?.to_owned(),
            updated_at: req_str(item, "updatedAt", "doc summary")?.to_owned(),
        });
    }
    let heads = match raw_heads {
        Some(val) => {
            let arr = val
                .as_array()
                .ok_or_else(|| SyncError::protocol("document lane heads must be array"))?;
            let mut out = Vec::with_capacity(arr.len());
            for h in arr {
                out.push(ContainerDocumentHeadWire {
                    id: req_str(h, "id", "doc head")?.to_owned(),
                    current_access_epoch: req_positive_i64(h, "currentAccessEpoch", "doc head")?,
                    current_access_state_hash: req_str(h, "currentAccessStateHash", "doc head")?
                        .to_owned(),
                    update_count: req_non_negative_i64(h, "updateCount", "doc head")?,
                    has_missing_blob_bytes: h
                        .get("hasMissingBlobBytes")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                });
            }
            Some(out)
        }
        None => None,
    };
    let raw_tombs = page
        .get("tombstones")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("document lane page missing tombstones"))?;
    let mut tombstones = Vec::with_capacity(raw_tombs.len());
    for t in raw_tombs {
        tombstones.push(ContainerDocumentTombstoneWire {
            container_id: req_str(t, "containerId", "doc tombstone")?.to_owned(),
            document_id: req_str(t, "documentId", "doc tombstone")?.to_owned(),
            updated_at: req_str(t, "updatedAt", "doc tombstone")?.to_owned(),
        });
    }
    Ok(ContainerDocumentLaneResult::Page {
        lane_id,
        items,
        heads,
        tombstones,
        has_more: req_bool(page, "hasMore", "document lane page")?,
        next_watermark: parse_watermark_opt(page.get("nextWatermark"), "doc lane page")?,
    })
}

#[inline(never)]
fn req_str<'a>(val: &'a Value, field: &str, label: &str) -> Result<&'a str, SyncError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}

#[inline(never)]
fn opt_str(val: &Value, field: &str) -> Result<Option<String>, SyncError> {
    match val.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(SyncError::Protocol(format!(
            "{field} must be string or null"
        ))),
    }
}

#[inline(never)]
fn req_bool(val: &Value, field: &str, label: &str) -> Result<bool, SyncError> {
    val.get(field)
        .and_then(Value::as_bool)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}

#[inline(never)]
fn req_positive_i64(val: &Value, field: &str, label: &str) -> Result<i64, SyncError> {
    val.get(field)
        .and_then(Value::as_i64)
        .filter(|&n| n >= 1)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing positive integer {field}")))
}

#[inline(never)]
fn req_non_negative_i64(val: &Value, field: &str, label: &str) -> Result<i64, SyncError> {
    val.get(field)
        .and_then(Value::as_i64)
        .filter(|&n| n >= 0)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing non-negative integer {field}")))
}

fn insert_lane_paging(
    obj: &mut Map<String, Value>,
    watermark: Option<&SyncWatermarkWire>,
    limit: Option<u32>,
) {
    obj.insert(
        "watermark".to_owned(),
        watermark.map_or(Value::Null, SyncWatermarkWire::to_json),
    );
    if let Some(lim) = limit {
        obj.insert("limit".to_owned(), serde_json::Value::from(lim));
    }
}
