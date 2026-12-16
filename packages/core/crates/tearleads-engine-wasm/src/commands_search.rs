//! Structured hybrid search (`searchDocuments`) for `tearleads-engine-wasm`.

use std::collections::BTreeSet;

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::DocumentProjectionRecord;
use tearleads_client::repos::search::{search_containers_hybrid, search_documents_hybrid};
use tearleads_core::canonical::StringMap;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

use crate::commands_queries::{
    ParsedScopeParams, decode_proj_row, resolve_scope_filter_parsed, sql_placeholders, sql_u64,
};
pub(crate) use crate::commands_query_scope::count_unhydrated_documents;
use crate::commands_query_scope::sql_placeholders_from;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

const MAX_SQL_IN_CONTAINERS: usize = 400;
const HYBRID_SEARCH_CANDIDATE_CAP: usize = 5_000;

#[derive(Clone, Copy)]
pub(crate) enum SearchSortKeyCore {
    Relevance,
    Modified,
    Name,
    Type,
}

#[derive(Clone, Copy)]
pub(crate) enum SearchSortDirCore {
    Asc,
    Desc,
}

pub(crate) struct SearchDocumentsCoreInput<'a> {
    pub(crate) query: &'a str,
    pub(crate) limit: usize,
    pub(crate) offset: usize,
    pub(crate) allow_empty_query: bool,
    pub(crate) document_kinds: Option<&'a [String]>,
    pub(crate) include_docs: bool,
    pub(crate) include_containers: bool,
    pub(crate) sort_key: SearchSortKeyCore,
    pub(crate) sort_dir: SearchSortDirCore,
    pub(crate) scope: ParsedScopeParams<'a>,
}

pub(crate) struct ContainerSearchRow {
    pub(crate) id: String,
    pub(crate) parent_id: Option<String>,
    pub(crate) organization_id: String,
    pub(crate) title: String,
    pub(crate) icon: Option<String>,
    pub(crate) updated_at: String,
}

pub(crate) enum SearchResultItemCore {
    Document(DocumentProjectionRecord),
    Container(ContainerSearchRow),
}

pub(crate) struct SearchDocumentsCoreResult {
    pub(crate) items: Vec<SearchResultItemCore>,
    pub(crate) total_count: usize,
    pub(crate) unhydrated_count: u64,
}

const fn search_doc_order_sql(key: SearchSortKeyCore, dir: SearchSortDirCore) -> &'static str {
    match (key, dir) {
        (SearchSortKeyCore::Modified, SearchSortDirCore::Asc) => "updated_at ASC, local_id ASC",
        (SearchSortKeyCore::Name, SearchSortDirCore::Asc) => "lower(title) ASC, local_id ASC",
        (SearchSortKeyCore::Name, SearchSortDirCore::Desc) => "lower(title) DESC, local_id ASC",
        (SearchSortKeyCore::Type, SearchSortDirCore::Asc) => {
            "document_kind ASC, lower(title) ASC, local_id ASC"
        }
        (SearchSortKeyCore::Type, SearchSortDirCore::Desc) => {
            "document_kind DESC, lower(title) DESC, local_id ASC"
        }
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
    input: &SearchDocumentsCoreInput<'_>,
    allowed_containers: Option<&BTreeSet<String>>,
) -> Result<Option<PagedDocRows>, (&'static str, String)> {
    if allowed_containers.is_some_and(BTreeSet::is_empty)
        || input.document_kinds.is_some_and(<[String]>::is_empty)
    {
        return Ok(Some(PagedDocRows {
            docs: Vec::new(),
            total_count: 0,
        }));
    }
    let (where_sql, bindings, in_sql) =
        build_doc_filter_sql(allowed_containers, input.document_kinds);
    if !in_sql {
        return Ok(None);
    }
    let cnt_res = storage
        .exec(&SqlQuery {
            sql: format!(r#"SELECT COUNT(*) AS cnt FROM "document_projection" WHERE {where_sql}"#),
            bindings: bindings.clone(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let total_count = cnt_res
        .rows
        .first()
        .map_or(0, |r| usize::try_from(sql_u64(r, "cnt")).unwrap_or(0));
    if total_count == 0 || input.offset >= total_count {
        return Ok(Some(PagedDocRows {
            docs: Vec::new(),
            total_count,
        }));
    }
    let (lim_idx, off_idx) = (bindings.len() + 1, bindings.len() + 2);
    let mut page_binds = bindings;
    page_binds.push(SqlValue::Integer(
        i64::try_from(input.limit).unwrap_or(i64::MAX),
    ));
    page_binds.push(SqlValue::Integer(
        i64::try_from(input.offset).unwrap_or(i64::MAX),
    ));
    let order_sql = search_doc_order_sql(input.sort_key, input.sort_dir);
    let page_res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT local_id, document_id, container_id, organization_id,
                          document_kind, icon, title, updated_at
                   FROM "document_projection"
                   WHERE {where_sql} ORDER BY {order_sql}
                   LIMIT ?{lim_idx} OFFSET ?{off_idx}"#
            ),
            bindings: page_binds,
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let docs = page_res.rows.iter().filter_map(decode_proj_row).collect();
    Ok(Some(PagedDocRows { docs, total_count }))
}

/// Core hybrid search shared between Protobuf and JSON/slice dispatchers.
#[inline(never)]
pub(crate) fn search_documents_core<H: EngineHostCallbacks>(
    host: &H,
    input: &SearchDocumentsCoreInput<'_>,
) -> Result<SearchDocumentsCoreResult, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let scope = resolve_scope_filter_parsed(&mut storage, &input.scope)?;
    let unhydrated_count = count_unhydrated_documents(
        &mut storage,
        scope.allowed_container_ids.as_ref(),
        input.document_kinds,
    )?;

    if input.query.trim().is_empty()
        && input.allow_empty_query
        && input.include_docs
        && !input.include_containers
        && let Some(paged) =
            query_empty_docs_paged_sql(&mut storage, input, scope.allowed_container_ids.as_ref())?
    {
        return Ok(SearchDocumentsCoreResult {
            items: paged
                .docs
                .into_iter()
                .map(SearchResultItemCore::Document)
                .collect(),
            total_count: paged.total_count,
            unhydrated_count,
        });
    }

    let mut items: Vec<SearchCandidate> = Vec::new();
    if input.include_docs {
        collect_matching_doc_items(
            &mut storage,
            input,
            scope.allowed_container_ids.as_ref(),
            &mut items,
        )?;
    }
    if input.include_containers {
        collect_matching_container_items(
            &mut storage,
            input.query,
            input.allow_empty_query,
            &scope,
            &mut items,
        )?;
    }
    apply_search_sort(input.sort_key, input.sort_dir, &mut items);
    let total_count = items.len();
    let page_items = items
        .into_iter()
        .skip(input.offset)
        .take(input.limit)
        .map(|c| c.payload)
        .collect();
    Ok(SearchDocumentsCoreResult {
        items: page_items,
        total_count,
        unhydrated_count,
    })
}

struct SearchCandidate {
    updated_at: String,
    title_lower: String,
    kind: String,
    payload: SearchResultItemCore,
}

#[inline(never)]
fn collect_matching_doc_items<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SearchDocumentsCoreInput<'_>,
    allowed_containers: Option<&BTreeSet<String>>,
    items: &mut Vec<SearchCandidate>,
) -> Result<(), (&'static str, String)> {
    let (query, allow_empty_query, document_kinds) =
        (input.query, input.allow_empty_query, input.document_kinds);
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
                       WHERE {where_sql} ORDER BY updated_at DESC, local_id ASC"#
                ),
                bindings,
            })
            .map_err(crate::cmd_errors::repo_err)?;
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
                payload: SearchResultItemCore::Document(proj),
            });
        }
        return Ok(());
    }
    let candidate_doc_ids = search_documents_hybrid(storage, query, HYBRID_SEARCH_CANDIDATE_CAP)
        .map_err(crate::cmd_errors::repo_err)?;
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
            payload: SearchResultItemCore::Document(proj),
        });
    }
    Ok(())
}

#[inline(never)]
fn load_projections_by_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    ids: &[String],
) -> Result<StringMap<DocumentProjectionRecord>, (&'static str, String)> {
    let mut by_id = StringMap::new();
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
            .map_err(crate::cmd_errors::repo_err)?;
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
            .map_err(crate::cmd_errors::repo_err)?
    };
    for cid in c_ids {
        if let Some(ref allowed) = scope.allowed_search_container_ids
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
            payload: SearchResultItemCore::Container(ContainerSearchRow {
                id: c.id.clone(),
                parent_id: c.parent_id.clone(),
                organization_id: c.organization_id.clone(),
                title,
                icon: c.icon.clone(),
                updated_at: c.local_updated_at.clone(),
            }),
        });
    }
    Ok(())
}

#[inline(never)]
fn apply_search_sort(
    key: SearchSortKeyCore,
    dir: SearchSortDirCore,
    items: &mut [SearchCandidate],
) {
    if matches!(key, SearchSortKeyCore::Relevance) {
        return;
    }
    tearleads_core::canonical::sort_stable_by(items, |a, b| {
        let ord = match key {
            SearchSortKeyCore::Modified => a.updated_at.cmp(&b.updated_at),
            SearchSortKeyCore::Name => a.title_lower.cmp(&b.title_lower),
            SearchSortKeyCore::Type => a
                .kind
                .cmp(&b.kind)
                .then_with(|| a.title_lower.cmp(&b.title_lower)),
            SearchSortKeyCore::Relevance => std::cmp::Ordering::Equal,
        };
        match dir {
            SearchSortDirCore::Asc => ord,
            SearchSortDirCore::Desc => ord.reverse(),
        }
    });
}
