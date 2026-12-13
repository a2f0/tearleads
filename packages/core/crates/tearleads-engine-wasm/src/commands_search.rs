//! Structured hybrid search (`searchDocuments`) and contact/document identity
//! candidate lookup (`listContactIdentityCandidates`) for `tearleads-engine-wasm`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::documents::DocumentProjectionRecord;
use tearleads_client::repos::search::{search_containers_hybrid, search_documents_hybrid};
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

use crate::commands::{opt_bool, opt_limit, opt_str};
use crate::commands_queries::{
    decode_proj_row, encode_rich_document_summaries, opt_offset, parse_opt_str_list,
    resolve_scope_filter, sql_placeholders, sql_raw_str, sql_str, sql_u64,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

/// Counts unhydrated visible documents matching optional scope & kind filters.
pub(crate) fn count_unhydrated_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    allowed_containers: Option<&BTreeSet<String>>,
    document_kinds: Option<&[String]>,
) -> Result<u64, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT p.local_id, p.container_id, p.document_kind
                    FROM "document_projection" p
                    INNER JOIN "documents" d
                      ON d.app_kind = 'documents' AND d.local_id = p.local_id
                    WHERE d.document_id IS NOT NULL
                      AND COALESCE(d.snapshot_end_version, '') = ''
                      AND p.document_kind <> ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(
                ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
            )],
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    let mut count = 0_u64;
    for row in &res.rows {
        if let Some(allowed) = allowed_containers {
            let cid = sql_str(row, "container_id");
            if cid.as_deref().is_none_or(|c| !allowed.contains(c)) {
                continue;
            }
        }
        if let Some(kinds) = document_kinds {
            let kind = sql_raw_str(row, "document_kind");
            if !kinds.iter().any(|k| k == &kind) {
                continue;
            }
        }
        count = count.saturating_add(1);
    }
    Ok(count)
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

const HYBRID_SEARCH_CANDIDATE_CAP: usize = 100_000;

#[inline(never)]
fn collect_matching_doc_items<S: StoragePort + ?Sized>(
    storage: &mut S,
    query: &str,
    allow_empty_query: bool,
    allowed_containers: Option<&BTreeSet<String>>,
    document_kinds: Option<&[String]>,
    items: &mut Vec<SearchCandidate>,
) -> Result<(), (&'static str, String)> {
    let candidate_doc_ids: Vec<String> = if query.trim().is_empty() {
        if allow_empty_query {
            storage
                .exec(&SqlQuery {
                    sql: r#"SELECT local_id FROM "document_projection"
                            WHERE document_kind <> ?1
                            ORDER BY updated_at DESC, local_id ASC"#
                        .to_owned(),
                    bindings: vec![SqlValue::Text(
                        ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
                    )],
                })
                .map_err(|e| ("repo_error", e.to_string()))?
                .rows
                .iter()
                .filter_map(|r| sql_str(r, "local_id"))
                .collect()
        } else {
            return Ok(());
        }
    } else {
        search_documents_hybrid(storage, query, HYBRID_SEARCH_CANDIDATE_CAP)
            .map_err(|e| ("repo_error", e.to_string()))?
    };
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
    let sort_obj = params.get("sort").filter(|v| v.is_object());
    let key = sort_obj
        .and_then(|s| s.get("key"))
        .and_then(Value::as_str)
        .or_else(|| params.get("sort").and_then(Value::as_str));
    let asc = sort_obj
        .and_then(|s| s.get("direction"))
        .and_then(Value::as_str)
        == Some("asc");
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

/// Queries contact & document identity candidates by `userId`, `alias`,
/// `documentId`, or `localIds`.
#[inline(never)]
pub(crate) fn cmd_list_contact_identity_candidates<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let user_id = opt_str(params, "userId")?;
    let alias = opt_str(params, "alias")?;
    let document_id = opt_str(params, "documentId")?;
    let local_ids = parse_opt_str_list(params, "localIds")?;
    let limit = opt_limit(params, "limit", 100, 500)?;
    let lim_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut storage = HostStoragePort::new(host);

    if document_id.is_some() || local_ids.is_some() {
        let mut or_parts = Vec::new();
        let mut bindings = Vec::new();
        if let Some(ref lids) = local_ids
            && !lids.is_empty()
        {
            let start = bindings.len() + 1;
            let ph: String = (0..lids.len())
                .map(|i| format!("?{}", start + i))
                .collect::<Vec<_>>()
                .join(", ");
            or_parts.push(format!("d.local_id IN ({ph})"));
            for lid in lids {
                bindings.push(SqlValue::Text(lid.clone()));
            }
        }
        if let Some(did) = document_id {
            let idx = bindings.len() + 1;
            or_parts.push(format!(
                "(d.document_id = ?{idx} OR (d.document_id IS NULL AND d.recovery_document_id = ?{idx}))"
            ));
            bindings.push(SqlValue::Text(did.to_owned()));
        }
        if or_parts.is_empty() {
            return Ok(json!({ "candidates": [] }));
        }
        let lim_idx = bindings.len() + 1;
        bindings.push(SqlValue::Integer(lim_i64));
        let res = storage
            .exec(&SqlQuery {
                sql: format!(
                    r#"SELECT d.local_id, d.document_id, d.recovery_document_id,
                              p.container_id, p.updated_at,
                              c.user_id, c.first_name, c.last_name, c.nickname,
                              c.encapsulation_public_key, c.is_self
                       FROM "documents" d
                       LEFT JOIN "document_projection" p ON p.local_id = d.local_id
                       LEFT JOIN "contact_projection" c ON c.local_id = d.local_id
                       WHERE d.app_kind = 'documents' AND ({})
                       ORDER BY p.updated_at DESC, d.local_id DESC
                       LIMIT ?{lim_idx}"#,
                    or_parts.join(" OR ")
                ),
                bindings,
            })
            .map_err(|e| ("repo_error", e.to_string()))?;
        let candidates = res
            .rows
            .iter()
            .map(encode_identity_candidate_row)
            .collect::<Vec<_>>();
        return Ok(json!({ "candidates": candidates }));
    }

    let mut clauses = Vec::new();
    let mut bindings = Vec::new();
    if let Some(uid) = user_id {
        let idx = bindings.len() + 1;
        clauses.push(format!("c.user_id = ?{idx}"));
        bindings.push(SqlValue::Text(uid.to_owned()));
    }
    if let Some(al) = alias {
        let idx = bindings.len() + 1;
        let pat = format!("%{}%", al.trim().to_lowercase());
        clauses.push(format!(
            "(lower(c.nickname) LIKE ?{idx} OR lower(c.first_name) LIKE ?{idx} OR lower(c.last_name) LIKE ?{idx})"
        ));
        bindings.push(SqlValue::Text(pat));
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let lim_idx = bindings.len() + 1;
    bindings.push(SqlValue::Integer(lim_i64));
    let res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT c.local_id, c.document_id, d.recovery_document_id,
                          c.container_id, c.updated_at, c.user_id, c.first_name,
                          c.last_name, c.nickname, c.encapsulation_public_key, c.is_self
                   FROM "contact_projection" c
                   LEFT JOIN "documents" d
                     ON d.app_kind = 'documents' AND d.local_id = c.local_id
                   {where_sql}
                   ORDER BY c.is_self DESC, c.updated_at DESC, c.local_id ASC
                   LIMIT ?{lim_idx}"#
            ),
            bindings,
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    let candidates: Vec<Value> = res.rows.iter().map(encode_identity_candidate_row).collect();
    Ok(json!({ "candidates": candidates }))
}

fn encode_identity_candidate_row(row: &SqlRow) -> Value {
    json!({
        "localId": sql_raw_str(row, "local_id"),
        "documentId": sql_str(row, "document_id"),
        "containerId": sql_str(row, "container_id"),
        "recoveryDocumentId": sql_str(row, "recovery_document_id"),
        "userId": sql_str(row, "user_id"),
        "firstName": sql_str(row, "first_name"),
        "lastName": sql_str(row, "last_name"),
        "nickname": sql_str(row, "nickname"),
        "encapsulationPublicKey": sql_str(row, "encapsulation_public_key"),
        "isSelf": sql_u64(row, "is_self") != 0,
        "updatedAt": sql_str(row, "updated_at"),
    })
}
