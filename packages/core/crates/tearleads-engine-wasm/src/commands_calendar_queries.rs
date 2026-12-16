//! Enriched calendar item queries (`queryCalendar`) and calendar source listing
//! (`listCalendarSources`) with scope, org, trash, system-slot, and category
//! filters for `tearleads-engine-wasm`.

use std::collections::BTreeSet;
use std::fmt::Write as _;

#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::calendar::{DocumentCalendarItem, query_calendar_items_overlapping};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_core::canonical::StringMap;
use tearleads_engine::editing::can_write_effective_access_level;

#[cfg(not(target_arch = "wasm32"))]
use crate::commands::req_str;
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_queries::parse_opt_str_list;
use crate::commands_queries::{
    ParsedScopeParams, resolve_scope_filter_parsed, sql_placeholders, sql_raw_str, sql_str, sql_u64,
};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_query_scope::parse_scope_params;
use crate::commands_search::count_unhydrated_documents;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

pub(crate) struct CalendarDocJoin {
    pub(crate) document_id: Option<String>,
    pub(crate) container_id: Option<String>,
    pub(crate) document_kind: String,
    pub(crate) document_title: String,
    pub(crate) updated_at: String,
    pub(crate) can_write: bool,
    pub(crate) calendar_color: Option<String>,
}

pub(crate) struct CalendarSourceRow {
    pub(crate) local_id: String,
    pub(crate) document_id: Option<String>,
    pub(crate) container_id: Option<String>,
    pub(crate) container_name: String,
    pub(crate) organization_id: String,
    pub(crate) title: String,
    pub(crate) color: Option<String>,
    pub(crate) description: Option<String>,
    pub(crate) time_zone: Option<String>,
    pub(crate) can_write: bool,
    pub(crate) linked_container_count: u64,
    pub(crate) updated_at: String,
}

pub(crate) struct CalendarItemJoined {
    pub(crate) item: DocumentCalendarItem,
    pub(crate) container_id: Option<String>,
    pub(crate) document_id: Option<String>,
    pub(crate) can_write: bool,
    pub(crate) calendar_color: Option<String>,
    pub(crate) document_kind: Option<String>,
    pub(crate) document_title: Option<String>,
    pub(crate) updated_at: Option<String>,
    pub(crate) repeat_rule: Option<String>,
    pub(crate) exdates: Vec<String>,
}

pub(crate) struct QueryCalendarCoreInput<'a> {
    pub(crate) start_date: &'a str,
    pub(crate) end_date: &'a str,
    pub(crate) document_kinds: Option<&'a [String]>,
    pub(crate) categories: Option<&'a [String]>,
    pub(crate) source_ids: Option<&'a [String]>,
    pub(crate) excluded_source_ids: Option<&'a [String]>,
    pub(crate) scope: ParsedScopeParams<'a>,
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
                    r#"SELECT p.local_id, p.document_id, p.container_id, p.document_kind,
                         p.title, p.updated_at,
                         COALESCE(d.effective_access_level, 'admin') AS effective_access_level,
                         ci.calendar_color
                       FROM "document_projection" p
                       LEFT JOIN "documents" d ON d.app_kind = 'documents' AND d.local_id = p.local_id
                       LEFT JOIN "document_calendar_index" ci ON ci.local_id = p.local_id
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
) -> Result<Vec<CalendarSourceRow>, (&'static str, String)> {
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
                    LEFT JOIN "documents" d ON d.app_kind = 'documents' AND d.local_id = ci.local_id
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
        out.push(CalendarSourceRow {
            local_id: lid,
            document_id: sql_str(row, "document_id"),
            container_id: cid,
            container_name,
            organization_id: org_id,
            title: sql_raw_str(row, "title"),
            color: sql_str(row, "calendar_color"),
            description: sql_str(row, "calendar_description"),
            time_zone: sql_str(row, "calendar_time_zone"),
            can_write: can_write_effective_access_level(&level),
            linked_container_count: sql_u64(row, "link_count"),
            updated_at: sql_raw_str(row, "updated_at"),
        });
    }
    Ok(out)
}

#[cfg(not(target_arch = "wasm32"))]
fn encode_calendar_source_json(s: &CalendarSourceRow) -> Value {
    json!({
        "localId": s.local_id, "documentId": s.document_id, "containerId": s.container_id,
        "containerName": s.container_name, "organizationId": s.organization_id,
        "title": s.title, "color": s.color, "description": s.description,
        "timeZone": s.time_zone, "canWrite": s.can_write,
        "linkedContainerCount": s.linked_container_count, "updatedAt": s.updated_at,
    })
}

/// Core calendar-sources query shared by Protobuf and JSON dispatchers.
#[inline(never)]
pub(crate) fn list_calendar_sources_core<H: EngineHostCallbacks>(
    host: &H,
    parsed_scope: &ParsedScopeParams<'_>,
    document_kinds: Option<&[String]>,
) -> Result<(Vec<CalendarSourceRow>, u64), (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let scope = resolve_scope_filter_parsed(&mut storage, parsed_scope)?;
    let sources = load_calendar_sources_inner(
        &mut storage,
        scope.allowed_container_ids.as_ref(),
        &scope.all_containers,
        document_kinds,
    )?;
    let unhydrated = count_unhydrated_documents(
        &mut storage,
        scope.allowed_container_ids.as_ref(),
        document_kinds,
    )?;
    Ok((sources, unhydrated))
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_list_calendar_sources<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let document_kinds = parse_opt_str_list(params, "documentKinds")?;
    let scope = parse_scope_params(params)?;
    let (sources, unhydrated) =
        list_calendar_sources_core(host, &scope, document_kinds.as_deref())?;
    let encoded: Vec<Value> = sources.iter().map(encode_calendar_source_json).collect();
    Ok(json!({ "sources": encoded, "unhydratedDocumentCount": unhydrated }))
}

pub(crate) struct QueryCalendarCoreResult {
    pub(crate) items: Vec<CalendarItemJoined>,
    pub(crate) sources: Vec<CalendarSourceRow>,
    pub(crate) unhydrated: u64,
}

/// Core enriched calendar query shared by Protobuf and JSON/slice dispatchers.
#[inline(never)]
pub(crate) fn query_calendar_core<H: EngineHostCallbacks>(
    host: &H,
    input: &QueryCalendarCoreInput<'_>,
) -> Result<QueryCalendarCoreResult, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let scope = resolve_scope_filter_parsed(&mut storage, &input.scope)?;
    let raw_items =
        query_calendar_items_overlapping(&mut storage, input.start_date, input.end_date)
            .map_err(crate::cmd_errors::repo_err)?;
    let unique_lids: Vec<String> =
        tearleads_core::canonical::collect_btree_set(raw_items.iter().map(|i| i.local_id.clone()))
            .into_iter()
            .collect();
    let joins = load_calendar_doc_joins(&mut storage, &unique_lids)?;
    let items: Vec<CalendarItemJoined> = raw_items
        .into_iter()
        .filter_map(|item| {
            let joined = joins.get(&item.local_id);
            if !calendar_item_matches_filters(
                &item,
                joined,
                scope.allowed_container_ids.as_ref(),
                input,
            ) {
                return None;
            }
            let exdates: Vec<String> = item
                .exdates
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            let repeat_rule = format_repeat_rule(
                &item.repeat,
                item.repeat_interval,
                item.repeat_until.as_deref(),
            );
            Some(CalendarItemJoined {
                container_id: joined.and_then(|j| j.container_id.clone()),
                document_id: joined.and_then(|j| j.document_id.clone()),
                can_write: joined.is_some_and(|j| j.can_write),
                calendar_color: joined.and_then(|j| j.calendar_color.clone()),
                document_kind: joined.map(|j| j.document_kind.clone()),
                document_title: joined.map(|j| j.document_title.clone()),
                updated_at: joined.map(|j| j.updated_at.clone()),
                repeat_rule,
                exdates,
                item,
            })
        })
        .collect();
    let sources = load_calendar_sources_inner(
        &mut storage,
        scope.allowed_container_ids.as_ref(),
        &scope.all_containers,
        input.document_kinds,
    )?;
    let unhydrated = count_unhydrated_documents(
        &mut storage,
        scope.allowed_container_ids.as_ref(),
        input.document_kinds,
    )?;
    Ok(QueryCalendarCoreResult {
        items,
        sources,
        unhydrated,
    })
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_query_calendar<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let document_kinds = parse_opt_str_list(params, "documentKinds")?;
    let categories = parse_opt_str_list(params, "categories")?;
    let source_ids = parse_opt_str_list(params, "sourceLocalIds")?;
    let excluded_source_ids = parse_opt_str_list(params, "excludedSourceLocalIds")?;
    let scope = parse_scope_params(params)?;
    let QueryCalendarCoreResult {
        items,
        sources,
        unhydrated,
    } = query_calendar_core(
        host,
        &QueryCalendarCoreInput {
            start_date: req_str(params, "startDate")?,
            end_date: req_str(params, "endDate")?,
            document_kinds: document_kinds.as_deref(),
            categories: categories.as_deref(),
            source_ids: source_ids.as_deref(),
            excluded_source_ids: excluded_source_ids.as_deref(),
            scope,
        },
    )?;
    let out: Vec<Value> = items
        .iter()
        .map(|it| {
            json!({
                "localId": it.item.local_id, "itemKey": it.item.item_key,
                "category": it.item.category, "title": it.item.title,
                "allDay": it.item.all_day, "startDate": it.item.start_date,
                "startTime": it.item.start_time, "endDate": it.item.end_date,
                "endTime": it.item.end_time, "location": it.item.location,
                "containerId": it.container_id, "documentId": it.document_id,
                "rowId": it.item.row_id, "canWrite": it.can_write,
                "notes": it.item.notes, "timeZone": it.item.time_zone,
                "repeat": it.item.repeat, "repeatRule": it.repeat_rule,
                "repeatInterval": it.item.repeat_interval, "repeatUntil": it.item.repeat_until,
                "exdates": it.exdates, "calendarColor": it.calendar_color,
                "documentKind": it.document_kind, "documentTitle": it.document_title,
                "updatedAt": it.updated_at,
            })
        })
        .collect();
    let encoded_sources: Vec<Value> = sources.iter().map(encode_calendar_source_json).collect();
    Ok(json!({ "items": out, "sources": encoded_sources, "unhydratedDocumentCount": unhydrated }))
}

fn calendar_item_matches_filters(
    item: &DocumentCalendarItem,
    joined: Option<&CalendarDocJoin>,
    allowed_containers: Option<&BTreeSet<String>>,
    input: &QueryCalendarCoreInput<'_>,
) -> bool {
    if let Some(allowed) = allowed_containers
        && joined
            .and_then(|j| j.container_id.as_deref())
            .is_none_or(|c| !allowed.contains(c))
    {
        return false;
    }
    if let Some(kinds) = input.document_kinds
        && joined.is_none_or(|j| !kinds.iter().any(|k| k == &j.document_kind))
    {
        return false;
    }
    if let Some(cats) = input.categories
        && !cats.iter().any(|c| c == &item.category)
    {
        return false;
    }
    if let Some(srcs) = input.source_ids
        && !srcs.iter().any(|s| s == &item.local_id)
    {
        return false;
    }
    if let Some(excl) = input.excluded_source_ids
        && item.category == "event"
        && excl.iter().any(|s| s == &item.local_id)
    {
        return false;
    }
    true
}
