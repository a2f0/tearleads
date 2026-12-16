//! Paginated, searchable, grouped blob-info query (`listBlobInfo`) matching
//! `packages/client-sdk/src/workflows/container-contents/info/blobInfo.ts`.

#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Map, Value, json};
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort as _};

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

const BLOB_INFO_REFS_CTE: &str = "WITH blob_info_references AS (\
SELECT 'pending' AS attachment_kind,NULL AS blob_id,'storage:'||p.storage_key AS blob_key,\
p.byte_length,p.created_at AS changed_at_sort,dp.container_id,p.created_at,dp.icon AS document_icon,\
dp.document_id,dp.document_kind,dp.title AS document_title,p.local_id,p.mime_type,p.name,\
COALESCE(NULLIF(c.organization_id,''),NULLIF(dp.organization_id,'')) AS organization_id,\
LOWER(COALESCE(p.storage_key,'')||CHAR(0)||COALESCE(p.mime_type,'')||CHAR(0)||COALESCE(p.name,'')||\
CHAR(0)||COALESCE(p.local_id,'')||CHAR(0)||COALESCE(dp.document_id,'')||CHAR(0)||COALESCE(dp.title,'')||\
CHAR(0)||COALESCE(dp.container_id,'')||CHAR(0)||COALESCE(NULLIF(c.organization_id,''),NULLIF(dp.organization_id,''),'')||\
CHAR(0)||COALESCE(p.slot_id,'')) AS search_text,p.slot_id,p.storage_key,NULL AS updated_at \
FROM \"document_pending_attachments\" p \
LEFT JOIN \"document_projection\" dp ON dp.local_id=p.local_id \
LEFT JOIN \"containers\" c ON c.id=dp.container_id \
UNION ALL \
SELECT 'local' AS attachment_kind,a.blob_id,\
CASE WHEN a.blob_id IS NOT NULL AND a.blob_id<>'' THEN 'blob:'||a.blob_id ELSE 'storage:'||a.storage_key END AS blob_key,\
a.byte_length,a.updated_at AS changed_at_sort,dp.container_id,NULL AS created_at,dp.icon AS document_icon,\
dp.document_id,dp.document_kind,dp.title AS document_title,a.local_id,a.mime_type,\
json_extract(dpt.attachment_names,'$.'||json_quote(a.content_sha256||':'||a.slot_id)||'.name') AS name,\
COALESCE(NULLIF(c.organization_id,''),NULLIF(dp.organization_id,'')) AS organization_id,\
LOWER(COALESCE(a.blob_id,'')||CHAR(0)||COALESCE(a.storage_key,'')||CHAR(0)||\
COALESCE(json_extract(dpt.attachment_names,'$.'||json_quote(a.content_sha256||':'||a.slot_id)||'.search'),'')||\
CHAR(0)||COALESCE(a.mime_type,'')||CHAR(0)||COALESCE(a.local_id,'')||CHAR(0)||COALESCE(dp.document_id,'')||\
CHAR(0)||COALESCE(dp.title,'')||CHAR(0)||COALESCE(dp.container_id,'')||CHAR(0)||\
COALESCE(NULLIF(c.organization_id,''),NULLIF(dp.organization_id,''),'')||CHAR(0)||COALESCE(a.slot_id,'')) AS search_text,\
a.slot_id,a.storage_key,a.updated_at \
FROM \"document_attachment_blob_projection\" a \
LEFT JOIN \"document_projection_text\" dpt ON dpt.local_id=a.local_id \
LEFT JOIN \"document_projection\" dp ON dp.local_id=a.local_id \
LEFT JOIN \"containers\" c ON c.id=dp.container_id \
WHERE a.detached_at IS NULL)";

const GROUPED_SQL: &str = "SELECT MIN(NULLIF(r.blob_id,'')) AS blob_id,r.blob_key,MAX(r.byte_length) AS byte_length,\
COALESCE(MAX(NULLIF(r.updated_at,'')),MIN(NULLIF(r.created_at,''))) AS changed_at_sort,\
MIN(NULLIF(r.created_at,'')) AS created_at,COUNT(DISTINCT r.local_id) AS document_count,\
MIN(NULLIF(r.mime_type,'')) AS mime_type,MIN(NULLIF(r.name,'')) AS name,\
CASE WHEN COUNT(NULLIF(r.organization_id,''))=COUNT(*) AND COUNT(DISTINCT NULLIF(r.organization_id,''))=1 \
THEN MIN(NULLIF(r.organization_id,'')) ELSE NULL END AS organization_id,\
COUNT(*) AS reference_count,MIN(r.storage_key) AS storage_key,MAX(NULLIF(r.updated_at,'')) AS updated_at \
FROM blob_info_references r";

#[cfg(not(target_arch = "wasm32"))]
const REF_OPT_STR_COLS: &[(&str, &str)] = &[
    ("blobId", "blob_id"),
    ("containerId", "container_id"),
    ("createdAt", "created_at"),
    ("documentIcon", "document_icon"),
    ("documentId", "document_id"),
    ("documentKind", "document_kind"),
    ("documentTitle", "document_title"),
    ("mimeType", "mime_type"),
    ("name", "name"),
    ("updatedAt", "updated_at"),
];

#[cfg(not(target_arch = "wasm32"))]
const ROW_OPT_STR_COLS: &[(&str, &str)] = &[
    ("blobId", "blob_id"),
    ("createdAt", "created_at"),
    ("mimeType", "mime_type"),
    ("name", "name"),
    ("organizationId", "organization_id"),
    ("updatedAt", "updated_at"),
];

/// Typed query inputs shared between JSON and Protobuf `listBlobInfo` handlers.
pub(crate) struct BlobInfoQueryInput<'a> {
    pub(crate) query: &'a str,
    pub(crate) limit: i64,
    pub(crate) offset: i64,
    pub(crate) sort_key: Option<&'a str>,
    pub(crate) sort_asc: bool,
}

/// Typed grouped blob-info page returned by [`query_blob_info_rows`].
pub(crate) struct BlobInfoPage {
    pub(crate) total_count: i64,
    pub(crate) rows: Vec<(SqlRow, Vec<SqlRow>)>,
}

#[inline(never)]
pub(crate) fn opt_text(row: &SqlRow, col: &str) -> Option<String> {
    match row.columns.get(col) {
        Some(SqlValue::Text(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

#[inline(never)]
pub(crate) fn col_i64(row: &SqlRow, col: &str) -> i64 {
    match row.columns.get(col) {
        Some(SqlValue::Integer(n)) => *n,
        _ => 0,
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn fill_opt_strs(obj: &mut Map<String, Value>, row: &SqlRow, cols: &[(&str, &str)]) {
    for &(json_key, sql_col) in cols {
        let val = opt_text(row, sql_col).map_or(Value::Null, Value::String);
        let _ = obj.insert(json_key.to_owned(), val);
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn encode_reference(row: &SqlRow) -> Value {
    let mut obj = Map::new();
    fill_opt_strs(&mut obj, row, REF_OPT_STR_COLS);
    let _ = obj.insert(
        "attachmentKind".to_owned(),
        Value::String(opt_text(row, "attachment_kind").unwrap_or_else(|| "local".to_owned())),
    );
    let _ = obj.insert("byteLength".to_owned(), json!(col_i64(row, "byte_length")));
    let _ = obj.insert(
        "localId".to_owned(),
        Value::String(opt_text(row, "local_id").unwrap_or_default()),
    );
    let _ = obj.insert(
        "slotId".to_owned(),
        Value::String(opt_text(row, "slot_id").unwrap_or_default()),
    );
    let _ = obj.insert(
        "storageKey".to_owned(),
        Value::String(opt_text(row, "storage_key").unwrap_or_default()),
    );
    Value::Object(obj)
}

fn order_by_clause_for(key: Option<&str>, asc: bool) -> &'static str {
    match (key, asc) {
        (Some("mimeType"), true) => {
            "ORDER BY (mime_type IS NULL) ASC,mime_type COLLATE NOCASE ASC,changed_at_sort DESC,blob_key ASC"
        }
        (Some("mimeType"), false) => {
            "ORDER BY (mime_type IS NULL) ASC,mime_type COLLATE NOCASE DESC,changed_at_sort DESC,blob_key ASC"
        }
        (Some("byteLength"), true) => "ORDER BY byte_length ASC,changed_at_sort DESC,blob_key ASC",
        (Some("byteLength"), false) => {
            "ORDER BY byte_length DESC,changed_at_sort DESC,blob_key ASC"
        }
        (_, true) => "ORDER BY (changed_at_sort IS NULL) ASC,changed_at_sort ASC,blob_key ASC",
        (_, false) => "ORDER BY (changed_at_sort IS NULL) ASC,changed_at_sort DESC,blob_key ASC",
    }
}

fn build_grouped_cte(query: &str) -> (String, Vec<SqlValue>) {
    if query.is_empty() {
        (
            format!(
                "{BLOB_INFO_REFS_CTE},grouped_blob_info AS ({GROUPED_SQL} GROUP BY r.blob_key)"
            ),
            Vec::new(),
        )
    } else {
        let folded = query.to_lowercase();
        (
            format!(
                "{BLOB_INFO_REFS_CTE},matching_blob_keys AS (SELECT DISTINCT blob_key AS k FROM blob_info_references WHERE INSTR(search_text,?1) OR INSTR(search_text,LOWER(?2))),\
                 grouped_blob_info AS ({GROUPED_SQL} INNER JOIN matching_blob_keys m ON m.k=r.blob_key GROUP BY r.blob_key)"
            ),
            vec![SqlValue::Text(folded), SqlValue::Text(query.to_owned())],
        )
    }
}

/// Executes the grouped blob-info query and attaches per-blob reference rows.
pub(crate) fn query_blob_info_rows<H: EngineHostCallbacks>(
    host: &H,
    input: &BlobInfoQueryInput<'_>,
) -> Result<BlobInfoPage, (&'static str, String)> {
    let limit = input.limit.clamp(0, 999);
    let offset = input.offset.max(0);
    let order_by = order_by_clause_for(input.sort_key, input.sort_asc);
    let mut storage = HostStoragePort::new(host);

    let (grouped_cte, mut bindings) = build_grouped_cte(input.query.trim());

    let count_res = storage
        .exec(&SqlQuery {
            sql: format!("{grouped_cte} SELECT COUNT(*) AS total_count FROM grouped_blob_info"),
            bindings: bindings.clone(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let total_count = count_res
        .rows
        .first()
        .map_or(0, |r| col_i64(r, "total_count"));
    if limit == 0 || offset >= total_count {
        return Ok(BlobInfoPage {
            total_count,
            rows: Vec::new(),
        });
    }

    let li = bindings.len() + 1;
    let oi = bindings.len() + 2;
    bindings.push(SqlValue::Integer(limit));
    bindings.push(SqlValue::Integer(offset));
    let page_res = storage
        .exec(&SqlQuery {
            sql: format!(
                "{grouped_cte} SELECT * FROM grouped_blob_info {order_by} LIMIT ?{li} OFFSET ?{oi}"
            ),
            bindings,
        })
        .map_err(crate::cmd_errors::repo_err)?;

    let mut keyed_rows: Vec<(String, SqlRow, Vec<SqlRow>)> =
        Vec::with_capacity(page_res.rows.len());
    let mut ref_bindings: Vec<SqlValue> = Vec::with_capacity(page_res.rows.len());
    let mut placeholders = String::new();
    for (idx, row) in page_res.rows.into_iter().enumerate() {
        let key = opt_text(&row, "blob_key").unwrap_or_default();
        if idx > 0 {
            placeholders.push(',');
        }
        placeholders.push('?');
        placeholders.push_str(&(idx + 1).to_string());
        ref_bindings.push(SqlValue::Text(key.clone()));
        keyed_rows.push((key, row, Vec::new()));
    }

    if !ref_bindings.is_empty() {
        let refs_res = storage
            .exec(&SqlQuery {
                sql: format!(
                    "{BLOB_INFO_REFS_CTE} SELECT * FROM blob_info_references WHERE blob_key IN ({placeholders}) ORDER BY blob_key ASC,changed_at_sort DESC,local_id ASC,slot_id ASC"
                ),
                bindings: ref_bindings,
            })
            .map_err(crate::cmd_errors::repo_err)?;
        for row in refs_res.rows {
            if let Some(blob_key) = opt_text(&row, "blob_key")
                && let Some((_, _, refs)) = keyed_rows.iter_mut().find(|(k, _, _)| *k == blob_key)
            {
                refs.push(row);
            }
        }
    }

    Ok(BlobInfoPage {
        total_count,
        rows: keyed_rows
            .into_iter()
            .map(|(_, row, refs)| (row, refs))
            .collect(),
    })
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn cmd_list_blob_info<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let query = match params.get("query") {
        None | Some(Value::Null) => "",
        Some(Value::String(s)) => s.as_str(),
        Some(_) => {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "optional field 'query' must be a string",
            ));
        }
    };
    let limit = params.get("limit").and_then(Value::as_i64).unwrap_or(200);
    let offset = params.get("offset").and_then(Value::as_i64).unwrap_or(0);
    let sort = params.get("sort");
    let sort_key = sort.and_then(|s| s.get("key")).and_then(Value::as_str);
    let sort_asc = sort
        .and_then(|s| s.get("direction"))
        .and_then(Value::as_str)
        == Some("asc");

    let page = query_blob_info_rows(
        host,
        &BlobInfoQueryInput {
            query,
            limit,
            offset,
            sort_key,
            sort_asc,
        },
    )?;

    let rows: Vec<Value> = page
        .rows
        .into_iter()
        .map(|(row, refs)| {
            let mut obj = Map::new();
            fill_opt_strs(&mut obj, &row, ROW_OPT_STR_COLS);
            let _ = obj.insert("byteLength".to_owned(), json!(col_i64(&row, "byte_length")));
            let _ = obj.insert(
                "documentCount".to_owned(),
                json!(col_i64(&row, "document_count")),
            );
            let _ = obj.insert(
                "key".to_owned(),
                Value::String(opt_text(&row, "blob_key").unwrap_or_default()),
            );
            let _ = obj.insert(
                "referenceCount".to_owned(),
                json!(col_i64(&row, "reference_count")),
            );
            let _ = obj.insert(
                "storageKey".to_owned(),
                Value::String(opt_text(&row, "storage_key").unwrap_or_default()),
            );
            let encoded_refs: Vec<Value> = refs.iter().map(encode_reference).collect();
            let _ = obj.insert("references".to_owned(), Value::Array(encoded_refs));
            Value::Object(obj)
        })
        .collect();
    Ok(json!({ "rows": rows, "totalCount": page.total_count }))
}
