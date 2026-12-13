//! Structured hybrid search (`searchDocuments`) for `tearleads-engine-wasm`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::DocumentProjectionRecord;
use tearleads_client::repos::search::{search_containers_hybrid, search_documents_hybrid};
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

use crate::commands::{opt_bool, opt_limit};
use crate::commands_queries::{
    decode_proj_row, encode_rich_document_summaries, opt_offset, parse_opt_str_list,
    resolve_scope_filter, sql_placeholders, sql_u64,
};
pub(crate) use crate::commands_query_scope::count_unhydrated_documents;
use crate::commands_query_scope::sql_placeholders_from;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

const MAX_SQL_IN_CONTAINERS: usize = 400;

fn parse_search_sort(params: &Value) -> (Option<&str>, bool) {
    let sort_obj = params.get("sort").filter(|v| v.is_object());
    let key = sort_obj
        .and_then(|s| s.get("key"))
        .and_then(Value::as_str)
        .or_else(|| params.get("sort").and_then(Value::as_str));
    let asc = sort_obj
        .and_then(|s| s.get("direction"))
        .and_then(Value::as_str)
        == Some("asc");
    (key, asc)
}

fn search_doc_order_sql(params: &Value) -> &'static str {
    let (key, asc) = parse_search_sort(params);
    match (key, asc) {
        (Some("modified"), true) => "updated_at ASC, local_id ASC",
        (Some("name"), true) => "lower(title) ASC, local_id ASC",
        (Some("name"), false) => "lower(title) DESC, local_id ASC",
        (Some("type"), true) => "document_kind ASC, lower(title) ASC, local_id ASC",
        (Some("type"), false) => "document_kind DESC, lower(title) DESC, local_id ASC",
        _ => "updated_at DESC, local_id ASC",
    }
}

fn build_doc_filter_sql(
    allowed_containers: Option<&BTreeSet<String>>,
    document_kinds: Option<&[String]>,
) -> (String, Vec<SqlValue>, bool) {
    let mut clauses = vec!["document_kind <> ?1".to_owned()];
    let mut bindings = vec![SqlValue::Text(
        ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
    )];
    if let Some(kinds) = document_kinds {
        let ph = sql_placeholders_from(bindings.len() + 1, kinds.len());
        clauses.push(format!("document_kind IN ({ph})"));
        bindings.extend(kinds.iter().cloned().map(SqlValue::Text));
    }
    let filtered_containers_in_sql = match allowed_containers {
        Some(allowed) if allowed.len() <= MAX_SQL_IN_CONTAINERS => {
            let ph = sql_placeholders_from(bindings.len() + 1, allowed.len());
            clauses.push(format!("container_id IN ({ph})"));
            bindings.extend(allowed.iter().cloned().map(SqlValue::Text));
            true
        }
        None => true,
        Some(_) => false,
    };
    (clauses.join(" AND "), bindings, filtered_containers_in_sql)
}

struct PagedDocRows {
    docs: Vec<DocumentProjectionRecord>,
    total_count: usize,
}

#[inline(never)]
fn query_empty_docs_paged_sql<S: StoragePort + ?Sized>(
    storage: &mut S,
    params: &Value,
    allowed_containers: Option<&BTreeSet<String>>,
    document_kinds: Option<&[String]>,
    offset: usize,
    limit: usize,
) -> Result<Option<PagedDocRows>, (&'static str, String)> {
    if allowed_containers.is_some_and(BTreeSet::is_empty)
        || document_kinds.is_some_and(<[String]>::is_empty)
    {
        return Ok(Some(PagedDocRows {
            docs: Vec::new(),
            total_count: 0,
        }));
    }
    let (where_sql, bindings, in_sql) = build_doc_filter_sql(allowed_containers, document_kinds);
    if !in_sql {
        return Ok(None);
    }
    let cnt_res = storage
        .exec(&SqlQuery {
            sql: format!(r#"SELECT COUNT(*) AS cnt FROM "document_projection" WHERE {where_sql}"#),
            bindings: bindings.clone(),
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    let total_count = cnt_res
        .rows
        .first()
        .map_or(0, |r| usize::try_from(sql_u64(r, "cnt")).unwrap_or(0));
    if total_count == 0 || offset >= total_count {
        return Ok(Some(PagedDocRows {
            docs: Vec::new(),
            total_count,
        }));
    }
    let lim_idx = bindings.len() + 1;
    let off_idx = bindings.len() + 2;
    let mut page_binds = bindings;
    page_binds.push(SqlValue::Integer(i64::try_from(limit).unwrap_or(i64::MAX)));
    page_binds.push(SqlValue::Integer(i64::try_from(offset).unwrap_or(i64::MAX)));
    let order_sql = search_doc_order_sql(params);
    let page_res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT local_id, document_id, container_id, organization_id,
                          document_kind, icon, title, updated_at
                   FROM "document_projection"
                   WHERE {where_sql}
                   ORDER BY {order_sql}
                   LIMIT ?{lim_idx} OFFSET ?{off_idx}"#
            ),
            bindings: page_binds,
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    let docs = page_res.rows.iter().filter_map(decode_proj_row).collect();
    Ok(Some(PagedDocRows { docs, total_count }))
}

fn encode_doc_only_search_response<S: StoragePort + ?Sized>(
    storage: &mut S,
    paged: &PagedDocRows,
    unhydrated_count: u64,
) -> Result<Value, (&'static str, String)> {
    let local_ids: Vec<String> = paged.docs.iter().map(|d| d.local_id.clone()).collect();
    let page: Vec<Value> = encode_rich_document_summaries(storage, &paged.docs)?
        .into_iter()
        .map(|mut obj| {
            if let Some(m) = obj.as_object_mut() {
                m.insert("itemKind".to_owned(), Value::String("document".to_owned()));
            }
            obj
        })
        .collect();
    Ok(json!({
        "localIds": local_ids,
        "items": page,
        "totalCount": paged.total_count,
        "unhydratedDocumentCount": unhydrated_count,
    }))
}

/// Backward-compatible structured search (`searchDocuments`): always returns
/// `localIds` plus enriched `items`, `totalCount`, and `unhydratedDocumentCount`.
#[inline(never)]
pub(crate) fn cmd_search_documents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let query = params.get("query").and_then(Value::as_str).unwrap_or("");
    let limit = opt_limit(params, "limit", 50, 500)?;
    let offset = opt_offset(params)?;
    let allow_empty_query = opt_bool(params, "allowEmptyQuery", false)?;
    let document_kinds = parse_opt_str_list(params, "documentKinds")?;
    let item_kinds = parse_opt_str_list(params, "itemKinds")?;
    let include_docs = item_kinds
        .as_ref()
        .is_none_or(|ks| ks.iter().any(|k| k == "document"));
    let include_containers = match &item_kinds {
        Some(ks) => ks.iter().any(|k| k == "container"),
        None => document_kinds.is_none() && (params.get("scope").is_some() || allow_empty_query),
    };

    let mut storage = HostStoragePort::new(host);
    let scope = resolve_scope_filter(&mut storage, params)?;
    let unhydrated_count = count_unhydrated_documents(
        &mut storage,
        scope.allowed_container_ids.as_ref(),
        document_kinds.as_deref(),
    )?;

    if query.trim().is_empty()
        && allow_empty_query
        && include_docs
        && !include_containers
        && let Some(paged) = query_empty_docs_paged_sql(
            &mut storage,
            params,
            scope.allowed_container_ids.as_ref(),
            document_kinds.as_deref(),
            offset,
            limit,
        )?
    {
        return encode_doc_only_search_response(&mut storage, &paged, unhydrated_count);
    }

    let mut items: Vec<SearchCandidate> = Vec::new();
    if include_docs {
        collect_matching_doc_items(
            &mut storage,
            query,
            allow_empty_query,
            scope.allowed_container_ids.as_ref(),
            document_kinds.as_deref(),
            &mut items,
        )?;
    }
    if include_containers {
        collect_matching_container_items(
            &mut storage,
            query,
            allow_empty_query,
            &scope,
            &mut items,
        )?;
    }

    apply_search_sort(params, &mut items);
    let total_count = items.len();
    let page_candidates: Vec<SearchCandidate> =
        items.into_iter().skip(offset).take(limit).collect();
    let page_doc_projs: Vec<DocumentProjectionRecord> = page_candidates
        .iter()
        .filter_map(|c| match &c.payload {
            SearchPayload::Document(p) => Some(p.clone()),
            SearchPayload::Container(_) => None,
        })
        .collect();
    let mut rich_docs = encode_rich_document_summaries(&mut storage, &page_doc_projs)?.into_iter();
    let page: Vec<Value> = page_candidates
        .into_iter()
        .filter_map(|c| match c.payload {
            SearchPayload::Document(_) => {
                let mut obj = rich_docs.next()?;
                if let Some(m) = obj.as_object_mut() {
                    m.insert("itemKind".to_owned(), Value::String("document".to_owned()));
                }
                Some(obj)
            }
            SearchPayload::Container(v) => Some(v),
        })
        .collect();
    let local_ids: Vec<String> = page
        .iter()
        .filter_map(|v| {
            (v.get("itemKind").and_then(Value::as_str) == Some("document"))
                .then(|| v.get("localId").and_then(Value::as_str).map(str::to_owned))
                .flatten()
        })
        .collect();

    Ok(json!({
        "localIds": local_ids,
        "items": page,
        "totalCount": total_count,
        "unhydratedDocumentCount": unhydrated_count,
    }))
}

enum SearchPayload {
    Document(DocumentProjectionRecord),
    Container(Value),
}

struct SearchCandidate {
    updated_at: String,
    title_lower: String,
    kind: String,
    payload: SearchPayload,
}

const HYBRID_SEARCH_CANDIDATE_CAP: usize = 5_000;

#[inline(never)]
fn collect_matching_doc_items<S: StoragePort + ?Sized>(
    storage: &mut S,
    query: &str,
    allow_empty_query: bool,
    allowed_containers: Option<&BTreeSet<String>>,
    document_kinds: Option<&[String]>,
    items: &mut Vec<SearchCandidate>,
) -> Result<(), (&'static str, String)> {
    if allowed_containers.is_some_and(BTreeSet::is_empty)
        || document_kinds.is_some_and(<[String]>::is_empty)
    {
        return Ok(());
    }
    if query.trim().is_empty() {
        if !allow_empty_query {
            return Ok(());
        }
        let (where_sql, bindings, in_sql) =
            build_doc_filter_sql(allowed_containers, document_kinds);
        let res = storage
            .exec(&SqlQuery {
                sql: format!(
                    r#"SELECT local_id, document_id, container_id, organization_id,
                              document_kind, icon, title, updated_at
                       FROM "document_projection"
                       WHERE {where_sql}
                       ORDER BY updated_at DESC, local_id ASC"#
                ),
                bindings,
            })
            .map_err(|e| ("repo_error", e.to_string()))?;
        for row in &res.rows {
            let Some(proj) = decode_proj_row(row) else {
                continue;
            };
            if !in_sql
                && let Some(allowed) = allowed_containers
                && proj
                    .container_id
                    .as_deref()
                    .is_none_or(|c| !allowed.contains(c))
            {
                continue;
            }
            items.push(SearchCandidate {
                updated_at: proj.updated_at.clone(),
                title_lower: proj.title.to_lowercase(),
                kind: proj.document_kind.clone(),
                payload: SearchPayload::Document(proj),
            });
        }
        return Ok(());
    }
    let candidate_doc_ids = search_documents_hybrid(storage, query, HYBRID_SEARCH_CANDIDATE_CAP)
        .map_err(|e| ("repo_error", e.to_string()))?;
    if candidate_doc_ids.is_empty() {
        return Ok(());
    }
    let mut by_id = load_projections_by_ids(storage, &candidate_doc_ids)?;
    for lid in &candidate_doc_ids {
        let Some(proj) = by_id.remove(lid) else {
            continue;
        };
        if let Some(allowed) = allowed_containers
            && proj
                .container_id
                .as_deref()
                .is_none_or(|c| !allowed.contains(c))
        {
            continue;
        }
        if let Some(kinds) = document_kinds
            && !kinds.iter().any(|k| k == &proj.document_kind)
        {
            continue;
        }
        items.push(SearchCandidate {
            updated_at: proj.updated_at.clone(),
            title_lower: proj.title.to_lowercase(),
            kind: proj.document_kind.clone(),
            payload: SearchPayload::Document(proj),
        });
    }
    Ok(())
}

#[inline(never)]
fn load_projections_by_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    ids: &[String],
) -> Result<BTreeMap<String, DocumentProjectionRecord>, (&'static str, String)> {
    let mut by_id = BTreeMap::new();
    for chunk in ids.chunks(200) {
        let ph = sql_placeholders(chunk.len());
        let binds: Vec<SqlValue> = chunk.iter().map(|s| SqlValue::Text(s.clone())).collect();
        let res = storage
            .exec(&SqlQuery {
                sql: format!(
                    r#"SELECT local_id, document_id, container_id, organization_id,
                              document_kind, icon, title, updated_at
                       FROM "document_projection" WHERE local_id IN ({ph})"#
                ),
                bindings: binds,
            })
            .map_err(|e| ("repo_error", e.to_string()))?;
        for row in &res.rows {
            if let Some(proj) = decode_proj_row(row) {
                by_id.insert(proj.local_id.clone(), proj);
            }
        }
    }
    Ok(by_id)
}

#[inline(never)]
fn collect_matching_container_items<S: StoragePort + ?Sized>(
    storage: &mut S,
    query: &str,
    allow_empty_query: bool,
    scope: &crate::commands_queries::ScopeFilter,
    items: &mut Vec<SearchCandidate>,
) -> Result<(), (&'static str, String)> {
    let c_ids: Vec<String> = if query.trim().is_empty() {
        if allow_empty_query {
            scope.all_containers.keys().cloned().collect()
        } else {
            return Ok(());
        }
    } else {
        search_containers_hybrid(storage, query, HYBRID_SEARCH_CANDIDATE_CAP)
            .map_err(|e| ("repo_error", e.to_string()))?
    };
    for cid in c_ids {
        if let Some(ref allowed) = scope.allowed_container_ids
            && !allowed.contains(&cid)
        {
            continue;
        }
        let Some(c) = scope.all_containers.get(&cid) else {
            continue;
        };
        let title = c.display_name.clone().unwrap_or_else(|| {
            if c.parent_id.is_none() {
                "/"
            } else {
                "Untitled"
            }
            .to_owned()
        });
        items.push(SearchCandidate {
            updated_at: c.local_updated_at.clone(),
            title_lower: title.to_lowercase(),
            kind: "container".to_owned(),
            payload: SearchPayload::Container(json!({
                "itemKind": "container",
                "id": c.id,
                "parentId": c.parent_id,
                "organizationId": c.organization_id,
                "title": title,
                "icon": c.icon,
                "updatedAt": c.local_updated_at,
            })),
        });
    }
    Ok(())
}

#[inline(never)]
fn apply_search_sort(params: &Value, items: &mut [SearchCandidate]) {
    let (key, asc) = parse_search_sort(params);
    match key {
        Some("modified") => items.sort_by(|a, b| {
            if asc {
                a.updated_at.cmp(&b.updated_at)
            } else {
                b.updated_at.cmp(&a.updated_at)
            }
        }),
        Some("name") => items.sort_by(|a, b| {
            if asc {
                a.title_lower.cmp(&b.title_lower)
            } else {
                b.title_lower.cmp(&a.title_lower)
            }
        }),
        Some("type") => items.sort_by(|a, b| {
            let ord = a
                .kind
                .cmp(&b.kind)
                .then_with(|| a.title_lower.cmp(&b.title_lower));
            if asc { ord } else { ord.reverse() }
        }),
        _ => {}
    }
}
