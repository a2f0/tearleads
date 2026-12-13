//! Enriched document summaries, cross-container listing (`listAllDocuments`,
//! `loadDocumentSummary`), and shared scope visibility resolution for
//! `tearleads-engine-wasm`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};
use tearleads_client::repos::documents::DocumentProjectionRecord;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

use crate::commands::{opt_bool, opt_limit, opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

pub(crate) fn sql_str(row: &SqlRow, key: &str) -> Option<String> {
    match row.columns.get(key) {
        Some(SqlValue::Text(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

pub(crate) fn sql_raw_str(row: &SqlRow, key: &str) -> String {
    match row.columns.get(key) {
        Some(SqlValue::Text(s)) => s.clone(),
        _ => String::new(),
    }
}

pub(crate) fn sql_u64(row: &SqlRow, key: &str) -> u64 {
    match row.columns.get(key) {
        Some(SqlValue::Integer(n)) => u64::try_from(*n).unwrap_or(0),
        _ => 0,
    }
}

pub(crate) fn parse_opt_str_list(
    params: &Value,
    field: &str,
) -> Result<Option<Vec<String>>, (&'static str, String)> {
    let Some(raw) = params.get(field) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let Some(arr) = raw.as_array() else {
        return Err((
            "invalid_params",
            format!("optional field '{field}' must be an array of strings"),
        ));
    };
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(s) = entry.as_str().filter(|v| !v.is_empty()) else {
            return Err((
                "invalid_params",
                format!("every entry in '{field}' must be a non-empty string"),
            ));
        };
        out.push(s.to_owned());
    }
    Ok(Some(out))
}

pub(crate) fn opt_offset(params: &Value) -> Result<usize, (&'static str, String)> {
    match params.get("offset") {
        None | Some(Value::Null) => Ok(0),
        Some(raw) => raw
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| {
                (
                    "invalid_params",
                    "optional field 'offset' must be a non-negative integer".to_owned(),
                )
            }),
    }
}

/// Shared visibility scope filter for `searchDocuments`, `queryCalendar`, and
/// `listCalendarSources`.
pub(crate) struct ScopeFilter {
    pub(crate) allowed_container_ids: Option<BTreeSet<String>>,
    pub(crate) all_containers: BTreeMap<String, ContainerRecord>,
}

/// Resolves visible container IDs matching optional scope/folder/org/trash/slot
/// parameters. Returns `allowed_container_ids: None` when no scope filters were
/// supplied (preserving legacy unscoped behavior).
#[inline(never)]
pub(crate) fn resolve_scope_filter<S: StoragePort + ?Sized>(
    storage: &mut S,
    params: &Value,
) -> Result<ScopeFilter, (&'static str, String)> {
    let all_vec = list_all_containers(storage).map_err(|e| ("repo_error", e.to_string()))?;
    let all_containers: BTreeMap<String, ContainerRecord> =
        all_vec.iter().map(|c| (c.id.clone(), c.clone())).collect();

    let scope_obj = params.get("scope").filter(|v| v.is_object());
    let scope_kind = scope_obj
        .and_then(|s| s.get("kind"))
        .and_then(Value::as_str)
        .or_else(|| params.get("scope").and_then(Value::as_str));
    let folder_cid = scope_obj
        .and_then(|s| opt_str(s, "containerId").ok().flatten())
        .or(opt_str(params, "containerId")?);
    let include_subfolders = scope_obj
        .and_then(|s| s.get("includeSubfolders").and_then(Value::as_bool))
        .unwrap_or(opt_bool(params, "includeSubfolders", true)?);
    let include_trash = scope_obj
        .and_then(|s| s.get("includeTrash").and_then(Value::as_bool))
        .unwrap_or(opt_bool(params, "includeTrash", false)?);
    let trash_ids_list = scope_obj
        .and_then(|s| parse_opt_str_list(s, "trashContainerIds").ok().flatten())
        .or(parse_opt_str_list(params, "trashContainerIds")?);
    let org_id = scope_obj
        .and_then(|s| opt_str(s, "organizationId").ok().flatten())
        .or(opt_str(params, "organizationId")?)
        .or(opt_str(params, "currentOrganizationId")?);
    let visible_slots = parse_opt_str_list(params, "visibleSystemSlots")?;

    let has_any_scope = scope_kind.is_some()
        || folder_cid.is_some()
        || org_id.is_some()
        || trash_ids_list.is_some()
        || visible_slots.is_some();
    if !has_any_scope {
        return Ok(ScopeFilter {
            allowed_container_ids: None,
            all_containers,
        });
    }

    let trash_roots: BTreeSet<String> = trash_ids_list.unwrap_or_default().into_iter().collect();
    let visible_slot_set: Option<BTreeSet<String>> = visible_slots.map(|v| v.into_iter().collect());

    let mut children_by_parent: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for c in &all_vec {
        if let Some(ref pid) = c.parent_id {
            children_by_parent
                .entry(pid.clone())
                .or_default()
                .push(c.id.clone());
        }
    }

    let mut excluded_trash = BTreeSet::new();
    if !include_trash && !trash_roots.is_empty() {
        collect_descendants(
            &children_by_parent,
            trash_roots.iter().cloned().collect(),
            None,
            &mut excluded_trash,
        );
    }

    let mut allowed = BTreeSet::new();
    if let Some(root_cid) = folder_cid {
        if include_subfolders {
            let skip = (!trash_roots.contains(root_cid)).then_some(&excluded_trash);
            collect_descendants(
                &children_by_parent,
                vec![root_cid.to_owned()],
                skip,
                &mut allowed,
            );
        } else {
            allowed.insert(root_cid.to_owned());
        }
    } else {
        for c in &all_vec {
            if excluded_trash.contains(&c.id) {
                continue;
            }
            if let Some(org) = org_id
                && !c.organization_id.is_empty()
                && c.organization_id != org
            {
                continue;
            }
            if let Some(ref slots) = visible_slot_set
                && let Some(ref slot) = c.system_slot
                && !slot.is_empty()
                && !slots.contains(slot)
            {
                continue;
            }
            allowed.insert(c.id.clone());
        }
    }

    Ok(ScopeFilter {
        allowed_container_ids: Some(allowed),
        all_containers,
    })
}

fn collect_descendants(
    children_by_parent: &BTreeMap<String, Vec<String>>,
    mut stack: Vec<String>,
    excluded: Option<&BTreeSet<String>>,
    out: &mut BTreeSet<String>,
) {
    while let Some(cid) = stack.pop() {
        if excluded.is_some_and(|ex| ex.contains(&cid)) {
            continue;
        }
        if out.insert(cid.clone())
            && let Some(kids) = children_by_parent.get(&cid)
        {
            stack.extend(kids.iter().cloned());
        }
    }
}

struct DocExtraMeta {
    created_at: Option<String>,
    effective_access_level: Option<String>,
    access_state_hash: Option<String>,
    avatar: Option<Value>,
}

fn load_doc_extra_meta<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_ids: &[String],
) -> BTreeMap<String, DocExtraMeta> {
    let mut map = BTreeMap::new();
    if local_ids.is_empty() {
        return map;
    }
    for chunk in local_ids.chunks(200) {
        let placeholders: String = (1..=chunk.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let bindings: Vec<SqlValue> = chunk.iter().map(|s| SqlValue::Text(s.clone())).collect();
        if let Ok(res) = storage.exec(&SqlQuery {
            sql: format!(
                r#"SELECT
                     d.local_id,
                     d.effective_access_level,
                     d.access_state_hash,
                     (SELECT MIN(h.created_at) FROM "document_history_updates" h
                      WHERE h.app_kind = 'documents' AND h.local_id = d.local_id) AS created_at
                   FROM "documents" d
                   WHERE d.app_kind = 'documents' AND d.local_id IN ({placeholders})"#
            ),
            bindings: bindings.clone(),
        }) {
            for row in &res.rows {
                if let Some(lid) = sql_str(row, "local_id") {
                    map.insert(
                        lid,
                        DocExtraMeta {
                            created_at: sql_str(row, "created_at"),
                            effective_access_level: sql_str(row, "effective_access_level"),
                            access_state_hash: sql_str(row, "access_state_hash"),
                            avatar: None,
                        },
                    );
                }
            }
        }
        if let Ok(res) = storage.exec(&SqlQuery {
            sql: format!(
                r#"SELECT
                     av.local_id, ab.blob_id, ab.storage_key, ab.mime_type, ab.byte_length
                   FROM "document_avatar_projection" av
                   INNER JOIN "document_attachment_blob_projection" ab
                     ON ab.local_id = av.local_id
                    AND ab.slot_id = av.slot_id
                    AND ab.detached_at IS NULL
                   WHERE av.local_id IN ({placeholders})"#
            ),
            bindings,
        }) {
            for row in &res.rows {
                if let (Some(lid), Some(storage_key)) =
                    (sql_str(row, "local_id"), sql_str(row, "storage_key"))
                {
                    let avatar = json!({
                        "blobId": sql_str(row, "blob_id"),
                        "storageKey": storage_key,
                        "mimeType": sql_str(row, "mime_type"),
                        "byteLength": sql_u64(row, "byte_length"),
                    });
                    map.entry(lid)
                        .or_insert_with(|| DocExtraMeta {
                            created_at: None,
                            effective_access_level: None,
                            access_state_hash: None,
                            avatar: None,
                        })
                        .avatar = Some(avatar);
                }
            }
        }
    }
    map
}

/// Encodes enriched `EngineWasmDocumentSummary` JSON objects for a slice of
/// `DocumentProjectionRecord` rows.
#[inline(never)]
pub(crate) fn encode_rich_document_summaries<S: StoragePort + ?Sized>(
    storage: &mut S,
    docs: &[DocumentProjectionRecord],
) -> Vec<Value> {
    let ids: Vec<String> = docs.iter().map(|d| d.local_id.clone()).collect();
    let meta = load_doc_extra_meta(storage, &ids);
    docs.iter()
        .map(|d| {
            let extra = meta.get(&d.local_id);
            let created_at = extra
                .and_then(|e| e.created_at.as_deref())
                .unwrap_or(d.updated_at.as_str());
            json!({
                "localId": d.local_id,
                "documentId": d.document_id,
                "containerId": d.container_id,
                "documentKind": d.document_kind,
                "title": d.title,
                "icon": d.icon,
                "createdAt": created_at,
                "updatedAt": d.updated_at,
                "effectiveAccessLevel": extra.and_then(|e| e.effective_access_level.as_deref()),
                "accessStateHash": extra.and_then(|e| e.access_state_hash.as_deref()),
                "avatar": extra.and_then(|e| e.avatar.clone()),
            })
        })
        .collect()
}

pub(crate) fn decode_proj_row(row: &SqlRow) -> Option<DocumentProjectionRecord> {
    Some(DocumentProjectionRecord {
        local_id: sql_str(row, "local_id")?,
        document_id: sql_str(row, "document_id"),
        container_id: sql_str(row, "container_id"),
        organization_id: sql_str(row, "organization_id"),
        document_kind: sql_str(row, "document_kind").unwrap_or_else(|| "note".to_owned()),
        icon: sql_str(row, "icon"),
        title: sql_raw_str(row, "title"),
        updated_at: sql_raw_str(row, "updated_at"),
    })
}

/// Lists documents across containers with optional filters.
#[inline(never)]
pub(crate) fn cmd_list_all_documents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = opt_str(params, "containerId")?;
    let document_kind = opt_str(params, "documentKind")?;
    let organization_id = opt_str(params, "organizationId")?;
    let require_hydrated = opt_bool(params, "requireHydrated", false)?;
    let offset = opt_offset(params)?;
    let limit = opt_limit(params, "limit", 200, 2000)?;
    let sort_raw = opt_str(params, "sort")?.unwrap_or("updated_desc");
    let order_sql = match sort_raw {
        "updated_desc" | "modified_desc" => "p.updated_at DESC, p.local_id ASC",
        "updated_asc" | "modified_asc" => "p.updated_at ASC, p.local_id ASC",
        "title_asc" | "name_asc" => "lower(p.title) ASC, p.local_id ASC",
        "title_desc" | "name_desc" => "lower(p.title) DESC, p.local_id ASC",
        "kind_asc" | "type_asc" => "p.document_kind ASC, lower(p.title) ASC, p.local_id ASC",
        other => {
            return Err((
                "invalid_params",
                format!("unsupported document sort '{other}'"),
            ));
        }
    };

    let mut clauses = vec!["p.document_kind <> ?1".to_owned()];
    let mut bindings = vec![SqlValue::Text(
        ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
    )];
    if let Some(cid) = container_id {
        let idx = bindings.len() + 1;
        clauses.push(format!(
            "(p.container_id = ?{idx} OR EXISTS (SELECT 1 FROM \"document_container_projection\" l \
              WHERE (l.document_id = p.local_id OR (p.document_id IS NOT NULL AND l.document_id = p.document_id)) \
                AND l.container_id = ?{idx}))"
        ));
        bindings.push(SqlValue::Text(cid.to_owned()));
    }
    if let Some(kind) = document_kind {
        let idx = bindings.len() + 1;
        clauses.push(format!("p.document_kind = ?{idx}"));
        bindings.push(SqlValue::Text(kind.to_owned()));
    }
    if let Some(org) = organization_id {
        let idx = bindings.len() + 1;
        clauses.push(format!(
            "(p.organization_id = ?{idx} OR EXISTS (SELECT 1 FROM \"containers\" c \
              WHERE c.id = p.container_id AND c.organization_id = ?{idx}))"
        ));
        bindings.push(SqlValue::Text(org.to_owned()));
    }
    if require_hydrated {
        clauses.push(
            "NOT (d.document_id IS NOT NULL AND COALESCE(d.snapshot_end_version, '') = '')"
                .to_owned(),
        );
    }
    let where_sql = clauses.join(" AND ");
    let mut storage = HostStoragePort::new(host);

    let count_res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT COUNT(*) AS total
                   FROM "document_projection" p
                   LEFT JOIN "documents" d
                     ON d.app_kind = 'documents' AND d.local_id = p.local_id
                   WHERE {where_sql}"#
            ),
            bindings: bindings.clone(),
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    let total_count = count_res.rows.first().map_or(0, |r| sql_u64(r, "total"));

    let lim_idx = bindings.len() + 1;
    let off_idx = bindings.len() + 2;
    bindings.push(SqlValue::Integer(i64::try_from(limit).unwrap_or(i64::MAX)));
    bindings.push(SqlValue::Integer(i64::try_from(offset).unwrap_or(0)));
    let rows_res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT p.local_id, p.document_id, p.container_id, p.organization_id,
                          p.document_kind, p.icon, p.title, p.updated_at
                   FROM "document_projection" p
                   LEFT JOIN "documents" d
                     ON d.app_kind = 'documents' AND d.local_id = p.local_id
                   WHERE {where_sql}
                   ORDER BY {order_sql}
                   LIMIT ?{lim_idx} OFFSET ?{off_idx}"#
            ),
            bindings,
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    let projs: Vec<DocumentProjectionRecord> =
        rows_res.rows.iter().filter_map(decode_proj_row).collect();
    let documents = encode_rich_document_summaries(&mut storage, &projs);
    Ok(json!({
        "documents": documents,
        "totalCount": total_count,
    }))
}

/// Loads one enriched document summary by `localId`.
#[inline(never)]
pub(crate) fn cmd_load_document_summary<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let require_hydrated = opt_bool(params, "requireHydrated", false)?;
    let mut storage = HostStoragePort::new(host);
    let hydrated_sql = if require_hydrated {
        "AND NOT (d.document_id IS NOT NULL AND COALESCE(d.snapshot_end_version, '') = '')"
    } else {
        ""
    };
    let res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT p.local_id, p.document_id, p.container_id, p.organization_id,
                          p.document_kind, p.icon, p.title, p.updated_at
                   FROM "document_projection" p
                   LEFT JOIN "documents" d
                     ON d.app_kind = 'documents' AND d.local_id = p.local_id
                   WHERE p.local_id = ?1 {hydrated_sql}
                   LIMIT 1"#
            ),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })
        .map_err(|e| ("repo_error", e.to_string()))?;
    let document = res.rows.first().and_then(decode_proj_row).map(|proj| {
        encode_rich_document_summaries(&mut storage, std::slice::from_ref(&proj))
            .into_iter()
            .next()
            .unwrap_or(Value::Null)
    });
    Ok(json!({ "document": document }))
}
