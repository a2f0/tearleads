//! Batched HTTP queries and response parsers for
//! `POST /containers/parent-lanes/query` and `POST /containers/documents/query`.

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::repos::containers::TombstoneReason;
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
pub use crate::sync::crawl::containers_types::{
    ContainerDocumentLaneRequest, ContainerDocumentLaneResult, ContainerDocumentSummaryWire,
    ContainerDocumentTombstoneWire, ContainerLaneFailure, ContainerParentIdItemWire,
    ContainerParentLaneRequest, ContainerParentLaneResult, ContainerSummaryWire,
    ContainerTombstoneWire, DEFAULT_CONTAINER_READ_LANE_LIMIT, MAX_CONTAINER_READ_BATCH_LIMIT,
    MAX_CONTAINER_READ_LANES, SyncWatermarkWire,
};
use crate::sync::crawl::places::restore_parse::parse_watermark_opt;
use crate::sync::transport::fields_parse::{req_array, req_str};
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
    let mut asked = StringSet::new();
    let mut requests = Vec::with_capacity(lanes.len());
    for lane in lanes {
        let place = ("parentId", lane.parent_id.as_deref());
        let paging = (lane.watermark.as_ref(), lane.limit);
        let mut request = lane_request("parent", &mut asked, &lane.lane_id, place, paging)?;
        if lane.ids_only {
            if lane.parent_id.is_some() {
                return Err(SyncError::protocol(
                    "idsOnly is only valid on the root parent lane",
                ));
            }
            request.insert("idsOnly".to_owned(), Value::Bool(true));
        }
        requests.push(Value::Object(request));
    }

    let body = crate::json_obj! { "lanes": requests };
    let answer = client.post_json("/containers/parent-lanes/query", Some(&body), true)?;
    read_lane_results("parent", &asked, &answer, |lane_id, entry| {
        let ids_only = lanes
            .iter()
            .any(|lane| lane.ids_only && lane.lane_id == lane_id);
        if let Some(failure) = entry.get("failure") {
            let failure = parse_lane_failure(failure)?;
            Ok(ContainerParentLaneResult::Failure { lane_id, failure })
        } else if let Some(page) = entry.get("idsPage") {
            if !ids_only {
                return Err(SyncError::protocol(
                    "received idsPage for non-idsOnly parent lane",
                ));
            }
            parse_parent_ids_page(lane_id, page)
        } else if let Some(page) = entry.get("page") {
            if ids_only {
                return Err(SyncError::protocol(
                    "received full page for idsOnly parent lane",
                ));
            }
            parse_parent_full_page(lane_id, page)
        } else {
            Err(SyncError::protocol(
                "parent-lane result missing page, idsPage, and failure",
            ))
        }
    })
}

/// Queries `POST /containers/documents/query`, enforcing lane bounds, unique
/// lane IDs, and unique container IDs.
///
/// # Errors
/// Returns [`SyncError`] on invalid request, HTTP error, or malformed response.
pub fn query_container_document_lanes<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    lanes: &[ContainerDocumentLaneRequest],
) -> Result<Vec<ContainerDocumentLaneResult>, SyncError> {
    validate_lane_batch_bounds(lanes.len(), lanes.iter().map(|l| l.limit))?;
    let mut asked = StringSet::new();
    let mut containers = StringSet::new();
    let mut requests = Vec::with_capacity(lanes.len());
    for lane in lanes {
        let place = ("containerId", Some(lane.container_id.as_str()));
        let paging = (lane.watermark.as_ref(), lane.limit);
        let request = lane_request("document", &mut asked, &lane.lane_id, place, paging)?;
        if lane.container_id.is_empty() || !containers.insert(lane.container_id.clone()) {
            return Err(SyncError::protocol(
                "document lane request has empty or duplicate containerId",
            ));
        }
        requests.push(Value::Object(request));
    }

    let body = crate::json_obj! { "lanes": requests };
    let answer = client.post_json("/containers/documents/query", Some(&body), true)?;
    read_lane_results("document", &asked, &answer, |lane_id, entry| {
        if let Some(failure) = entry.get("failure") {
            let failure = parse_lane_failure(failure)?;
            Ok(ContainerDocumentLaneResult::Failure { lane_id, failure })
        } else if let Some(page) = entry.get("page") {
            parse_document_page(lane_id, page)
        } else {
            Err(SyncError::protocol(
                "document-lane result missing page and failure",
            ))
        }
    })
}

/// The request for one lane: its ID, which is new in `asked`, the folder that it lists,
/// and the page.
fn lane_request(
    kind: &str,
    asked: &mut StringSet,
    lane_id: &str,
    (place, folder): (&str, Option<&str>),
    (watermark, limit): (Option<&SyncWatermarkWire>, Option<u32>),
) -> Result<Map<String, Value>, SyncError> {
    if lane_id.is_empty() || !asked.insert(lane_id.to_owned()) {
        return Err(SyncError::Protocol(format!(
            "{kind} lane request has empty or duplicate laneId"
        )));
    }
    let mut request = Map::new();
    request.insert("laneId".to_owned(), Value::from(lane_id));
    request.insert(place.to_owned(), Value::from(folder));
    let watermark = watermark.map_or(Value::Null, SyncWatermarkWire::to_json);
    request.insert("watermark".to_owned(), watermark);
    if let Some(limit) = limit {
        request.insert("limit".to_owned(), Value::from(limit));
    }
    Ok(request)
}

/// Reads an answer that has to have one entry for each lane in `asked`.
fn read_lane_results<T>(
    kind: &str,
    asked: &StringSet,
    answer: &Value,
    read: impl Fn(String, &Value) -> Result<T, SyncError>,
) -> Result<Vec<T>, SyncError> {
    let refused = |why: &str| SyncError::Protocol(format!("{kind}-lanes response {why}"));
    let results = answer
        .get("results")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_CONTAINER_READ_LANES)
        .ok_or_else(|| refused("missing results"))?;
    let mut answered = StringSet::new();
    let mut lanes = Vec::with_capacity(results.len());
    for entry in results {
        let lane_id = req_str(entry, "laneId", &format!("{kind}-lane result"))?.to_owned();
        if !asked.contains(&lane_id) {
            return Err(SyncError::Protocol(format!(
                "unexpected laneId in {kind}-lanes response: {lane_id}"
            )));
        }
        if !answered.insert(lane_id.clone()) {
            return Err(SyncError::Protocol(format!(
                "duplicate laneId in {kind}-lanes response: {lane_id}"
            )));
        }
        lanes.push(read(lane_id, entry)?);
    }
    if answered.len() != asked.len() {
        return Err(refused("omitted one or more requested lanes"));
    }
    Ok(lanes)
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
    let items = req_array(page, "items", "idsPage")?.iter();
    Ok(ContainerParentLaneResult::IdsPage {
        lane_id,
        items: items.map(parse_parent_id_item).collect::<Result<_, _>>()?,
        has_more: req_bool(page, "hasMore", "idsPage")?,
        next_watermark: parse_watermark_opt(page.get("nextWatermark"), "idsPage")?,
    })
}

fn parse_parent_id_item(item: &Value) -> Result<ContainerParentIdItemWire, SyncError> {
    Ok(ContainerParentIdItemWire {
        id: req_str(item, "id", "idsPage item")?.to_owned(),
        organization_id: req_str(item, "organizationId", "idsPage item")?.to_owned(),
        parent_id: opt_str(item, "parentId")?,
        effective_access_level: req_str(item, "effectiveAccessLevel", "idsPage item")?.to_owned(),
        system_slot: opt_str(item, "systemSlot")?,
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
    let items = req_array(page, "items", "parent page")?.iter();
    let items = items
        .map(parse_container_summary)
        .collect::<Result<_, _>>()?;
    let tombstones = req_array(page, "tombstones", "parent page")?.iter();
    Ok(ContainerParentLaneResult::Page {
        lane_id,
        items,
        tombstones: tombstones
            .map(parse_container_tombstone)
            .collect::<Result<_, _>>()?,
        has_more: req_bool(page, "hasMore", "parent page")?,
        next_watermark: parse_watermark_opt(page.get("nextWatermark"), "parent page")?,
    })
}

fn parse_container_tombstone(tomb: &Value) -> Result<ContainerTombstoneWire, SyncError> {
    let reason = req_str(tomb, "reason", "container tombstone")?;
    let reason = TombstoneReason::parse(reason).ok_or_else(|| {
        SyncError::Protocol(format!("unknown container tombstone reason: {reason}"))
    })?;
    Ok(ContainerTombstoneWire {
        container_id: req_str(tomb, "containerId", "container tombstone")?.to_owned(),
        parent_id: opt_str(tomb, "parentId")?,
        reason,
        updated_at: req_str(tomb, "updatedAt", "container tombstone")?.to_owned(),
    })
}

fn parse_document_page(
    lane_id: String,
    page: &Value,
) -> Result<ContainerDocumentLaneResult, SyncError> {
    let label = "document lane page";
    let items = req_array(page, "items", label)?.iter();
    // Such a page lists its documents there, and would look empty.
    if page.get("heads").is_some() {
        return Err(SyncError::protocol("document lane must not return heads"));
    }
    let items = items
        .map(parse_document_summary)
        .collect::<Result<_, _>>()?;
    let tombstones = req_array(page, "tombstones", label)?.iter();
    Ok(ContainerDocumentLaneResult::Page {
        lane_id,
        items,
        tombstones: tombstones
            .map(parse_document_tombstone)
            .collect::<Result<_, _>>()?,
        has_more: req_bool(page, "hasMore", label)?,
        next_watermark: parse_watermark_opt(page.get("nextWatermark"), "doc lane page")?,
    })
}

fn parse_document_summary(item: &Value) -> Result<ContainerDocumentSummaryWire, SyncError> {
    let linked = req_array(item, "linkedContainerIds", "doc summary")?.iter();
    let linked_container_ids = linked
        .map(|id| id.as_str().map(str::to_owned))
        .collect::<Option<_>>()
        .ok_or_else(|| SyncError::protocol("linkedContainerIds entry must be string"))?;
    Ok(ContainerDocumentSummaryWire {
        id: req_str(item, "id", "doc summary")?.to_owned(),
        current_access_epoch: req_positive_i64(item, "currentAccessEpoch", "doc summary")?,
        current_access_state_hash: req_str(item, "currentAccessStateHash", "doc summary")?
            .to_owned(),
        effective_access_level: req_str(item, "effectiveAccessLevel", "doc summary")?.to_owned(),
        linked_container_ids,
        update_count: req_non_negative_i64(item, "updateCount", "doc summary")?,
        has_missing_blob_bytes: item
            .get("hasMissingBlobBytes")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        created_at: req_str(item, "createdAt", "doc summary")?.to_owned(),
        updated_at: req_str(item, "updatedAt", "doc summary")?.to_owned(),
    })
}

fn parse_document_tombstone(tomb: &Value) -> Result<ContainerDocumentTombstoneWire, SyncError> {
    Ok(ContainerDocumentTombstoneWire {
        container_id: req_str(tomb, "containerId", "doc tombstone")?.to_owned(),
        document_id: req_str(tomb, "documentId", "doc tombstone")?.to_owned(),
        updated_at: req_str(tomb, "updatedAt", "doc tombstone")?.to_owned(),
    })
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
