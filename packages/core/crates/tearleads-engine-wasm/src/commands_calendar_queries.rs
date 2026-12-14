//! Enriched calendar item queries (`queryCalendar`) and calendar source listing
//! (`listCalendarSources`) with scope, org, trash, system-slot, and category
//! filters for `tearleads-engine-wasm`.

use std::collections::BTreeSet;
use std::fmt::Write as _;

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::calendar::query_calendar_items_overlapping;
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_core::canonical::StringMap;
use tearleads_engine::editing::can_write_effective_access_level;

use crate::commands::req_str;
use crate::commands_queries::{
    parse_opt_str_list, resolve_scope_filter, sql_placeholders, sql_raw_str, sql_str, sql_u64,
};
use crate::commands_search::count_unhydrated_documents;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

struct CalendarDocJoin {
    document_id: Option<String>,
    container_id: Option<String>,
    document_kind: String,
    document_title: String,
    updated_at: String,
    can_write: bool,
    calendar_color: Option<String>,
}

fn format_repeat_rule(repeat: &str, interval: i64, until: Option<&str>) -> Option<String> {
    if repeat.is_empty() {
        return None;
    }
    let freq = match repeat {
        "daily" => "DAILY",
        "weekly" => "WEEKLY",
        "monthly" => "MONTHLY",
        "yearly" => "YEARLY",
        other => other,
    };
    let mut rule = format!("FREQ={freq}");
    if interval > 1 {
        let _ = write!(rule, ";INTERVAL={interval}");
    }
    if let Some(u) = until.filter(|s| !s.is_empty()) {
        let _ = write!(rule, ";UNTIL={u}");
    }
    Some(rule)
}

#[inline(never)]
fn load_calendar_doc_joins<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_ids: &[String],
) -> Result<StringMap<CalendarDocJoin>, (&'static str, String)> {
    let mut map = StringMap::new();
    for chunk in local_ids.chunks(200) {
        let ph = sql_placeholders(chunk.len());
        let binds: Vec<SqlValue> = chunk.iter().map(|s| SqlValue::Text(s.clone())).collect();
        let res = storage
            .exec(&SqlQuery {
                sql: format!(
                    r#"SELECT
                         p.local_id, p.document_id, p.container_id, p.document_kind,
                         p.title, p.updated_at,
                         COALESCE(d.effective_access_level, 'admin') AS effective_access_level,
                         ci.calendar_color
                       FROM "document_projection" p
                       LEFT JOIN "documents" d
                         ON d.app_kind = 'documents' AND d.local_id = p.local_id
                       LEFT JOIN "document_calendar_index" ci
                         ON ci.local_id = p.local_id
                       WHERE p.local_id IN ({ph})"#
                ),
                bindings: binds,
            })
            .map_err(crate::cmd_errors::repo_err)?;
        for row in &res.rows {
            if let Some(lid) = sql_str(row, "local_id") {
                let level = sql_raw_str(row, "effective_access_level");
                map.insert(
                    lid,
                    CalendarDocJoin {
                        document_id: sql_str(row, "document_id"),
                        container_id: sql_str(row, "container_id"),
                        document_kind: sql_str(row, "document_kind")
                            .unwrap_or_else(|| "calendar".to_owned()),
                        document_title: sql_raw_str(row, "title"),
                        updated_at: sql_raw_str(row, "updated_at"),
                        can_write: can_write_effective_access_level(&level),
                        calendar_color: sql_str(row, "calendar_color"),
                    },
                );
            }
        }
    }
    Ok(map)
}

#[inline(never)]
fn load_calendar_sources_inner<S: StoragePort + ?Sized>(
    storage: &mut S,
    allowed_containers: Option<&BTreeSet<String>>,
    all_containers: &StringMap<ContainerRecord>,
    document_kinds: Option<&[String]>,
) -> Result<Vec<Value>, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT
                      ci.local_id, ci.calendar_color, ci.calendar_description, ci.calendar_time_zone,
                      p.document_id, p.container_id, p.organization_id, p.document_kind,
                      p.title, p.updated_at,
                      COALESCE(d.effective_access_level, 'admin') AS effective_access_level,
                      (SELECT COUNT(*) FROM "document_container_projection" l
                       WHERE l.document_id = p.local_id
                          OR (p.document_id IS NOT NULL AND l.document_id = p.document_id)) AS link_count
                    FROM "document_calendar_index" ci
                    INNER JOIN "document_projection" p ON p.local_id = ci.local_id
                    LEFT JOIN "documents" d
                      ON d.app_kind = 'documents' AND d.local_id = ci.local_id
                    WHERE ci.is_calendar_source = 1
                    ORDER BY lower(p.title) ASC, ci.local_id ASC"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;

    let mut out = Vec::new();
    for row in &res.rows {
        let Some(lid) = sql_str(row, "local_id") else {
            continue;
        };
        let cid = sql_str(row, "container_id");
        if let Some(allowed) = allowed_containers
            && cid.as_deref().is_none_or(|c| !allowed.contains(c))
        {
            continue;
        }
        let doc_kind = sql_str(row, "document_kind").unwrap_or_else(|| "calendar".to_owned());
        if let Some(kinds) = document_kinds
            && !kinds.iter().any(|k| k == &doc_kind)
        {
            continue;
        }
        let ctr = cid.as_deref().and_then(|c| all_containers.get(c));
        let container_name = ctr.and_then(|c| c.display_name.clone()).unwrap_or_else(|| {
            if ctr.is_some_and(|c| c.parent_id.is_none()) {
                "/".to_owned()
            } else {
                String::new()
            }
        });
        let org_id = ctr
            .map(|c| c.organization_id.clone())
            .or_else(|| sql_str(row, "organization_id"))
            .unwrap_or_default();
        let level = sql_raw_str(row, "effective_access_level");
        out.push(json!({
            "localId": lid,
            "documentId": sql_str(row, "document_id"),
            "containerId": cid,
            "containerName": container_name,
            "organizationId": org_id,
            "title": sql_raw_str(row, "title"),
            "color": sql_str(row, "calendar_color"),
            "description": sql_str(row, "calendar_description"),
            "timeZone": sql_str(row, "calendar_time_zone"),
            "canWrite": can_write_effective_access_level(&level),
            "linkedContainerCount": sql_u64(row, "link_count"),
            "updatedAt": sql_raw_str(row, "updated_at"),
        }));
    }
    Ok(out)
}

/// Lists calendar source documents matching optional scope/org/trash filters.
#[inline(never)]
pub(crate) fn cmd_list_calendar_sources<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let document_kinds = parse_opt_str_list(params, "documentKinds")?;
    let mut storage = HostStoragePort::new(host);
    let scope = resolve_scope_filter(&mut storage, params)?;
    let sources = load_calendar_sources_inner(
        &mut storage,
        scope.allowed_container_ids.as_ref(),
        &scope.all_containers,
        document_kinds.as_deref(),
    )?;
    let unhydrated = count_unhydrated_documents(
        &mut storage,
        scope.allowed_container_ids.as_ref(),
        document_kinds.as_deref(),
    )?;
    Ok(json!({
        "sources": sources,
        "unhydratedDocumentCount": unhydrated,
    }))
}

/// Backward-compatible enriched calendar query (`queryCalendar`): preserves all
/// legacy `EngineWasmCalendarItem` fields while adding `containerId`, `documentId`,
/// `rowId`, `canWrite`, `notes`, `timeZone`, `repeat`, `repeatRule`,
/// `repeatInterval`, `repeatUntil`, `exdates`, `calendarColor`, `documentKind`,
/// `documentTitle`, `updatedAt`, plus `sources` and `unhydratedDocumentCount`.
#[inline(never)]
pub(crate) fn cmd_query_calendar<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let start_date = req_str(params, "startDate")?;
    let end_date = req_str(params, "endDate")?;
    let document_kinds = parse_opt_str_list(params, "documentKinds")?;
    let categories = parse_opt_str_list(params, "categories")?;
    let source_ids = parse_opt_str_list(params, "sourceLocalIds")?;
    let excluded_source_ids = parse_opt_str_list(params, "excludedSourceLocalIds")?;

    let mut storage = HostStoragePort::new(host);
    let scope = resolve_scope_filter(&mut storage, params)?;
    let raw_items = query_calendar_items_overlapping(&mut storage, start_date, end_date)
        .map_err(crate::cmd_errors::repo_err)?;

    let unique_lids: Vec<String> =
        tearleads_core::canonical::collect_btree_set(raw_items.iter().map(|i| i.local_id.clone()))
            .into_iter()
            .collect();
    let joins = load_calendar_doc_joins(&mut storage, &unique_lids)?;
    let out: Vec<Value> = raw_items
        .into_iter()
        .filter_map(|item| {
            let joined = joins.get(&item.local_id);
            if !calendar_item_matches_filters(
                &item,
                joined,
                scope.allowed_container_ids.as_ref(),
                document_kinds.as_deref(),
                categories.as_deref(),
                source_ids.as_deref(),
                excluded_source_ids.as_deref(),
            ) {
                return None;
            }
            Some(encode_calendar_item(&item, joined))
        })
        .collect();

    let sources = load_calendar_sources_inner(
        &mut storage,
        scope.allowed_container_ids.as_ref(),
        &scope.all_containers,
        document_kinds.as_deref(),
    )?;
    let unhydrated = count_unhydrated_documents(
        &mut storage,
        scope.allowed_container_ids.as_ref(),
        document_kinds.as_deref(),
    )?;

    Ok(json!({
        "items": out,
        "sources": sources,
        "unhydratedDocumentCount": unhydrated,
    }))
}

fn calendar_item_matches_filters(
    item: &tearleads_client::repos::calendar::DocumentCalendarItem,
    joined: Option<&CalendarDocJoin>,
    allowed_containers: Option<&BTreeSet<String>>,
    document_kinds: Option<&[String]>,
    categories: Option<&[String]>,
    source_ids: Option<&[String]>,
    excluded_source_ids: Option<&[String]>,
) -> bool {
    if let Some(allowed) = allowed_containers
        && joined
            .and_then(|j| j.container_id.as_deref())
            .is_none_or(|c| !allowed.contains(c))
    {
        return false;
    }
    if let Some(kinds) = document_kinds
        && joined.is_none_or(|j| !kinds.iter().any(|k| k == &j.document_kind))
    {
        return false;
    }
    if let Some(cats) = categories
        && !cats.iter().any(|c| c == &item.category)
    {
        return false;
    }
    if let Some(srcs) = source_ids
        && !srcs.iter().any(|s| s == &item.local_id)
    {
        return false;
    }
    if let Some(excl) = excluded_source_ids
        && item.category == "event"
        && excl.iter().any(|s| s == &item.local_id)
    {
        return false;
    }
    true
}

#[inline(never)]
fn encode_calendar_item(
    item: &tearleads_client::repos::calendar::DocumentCalendarItem,
    joined: Option<&CalendarDocJoin>,
) -> Value {
    let exdates: Vec<&str> = item
        .exdates
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let repeat_rule = format_repeat_rule(
        &item.repeat,
        item.repeat_interval,
        item.repeat_until.as_deref(),
    );
    json!({
        "localId": item.local_id,
        "itemKey": item.item_key,
        "category": item.category,
        "title": item.title,
        "allDay": item.all_day,
        "startDate": item.start_date,
        "startTime": item.start_time,
        "endDate": item.end_date,
        "endTime": item.end_time,
        "location": item.location,
        "containerId": joined.and_then(|j| j.container_id.as_deref()),
        "documentId": joined.and_then(|j| j.document_id.as_deref()),
        "rowId": item.row_id,
        "canWrite": joined.is_some_and(|j| j.can_write),
        "notes": item.notes,
        "timeZone": item.time_zone,
        "repeat": item.repeat,
        "repeatRule": repeat_rule,
        "repeatInterval": item.repeat_interval,
        "repeatUntil": item.repeat_until,
        "exdates": exdates,
        "calendarColor": joined.and_then(|j| j.calendar_color.as_deref()),
        "documentKind": joined.map(|j| j.document_kind.as_str()),
        "documentTitle": joined.map(|j| j.document_title.as_str()),
        "updatedAt": joined.map(|j| j.updated_at.as_str()),
    })
}
