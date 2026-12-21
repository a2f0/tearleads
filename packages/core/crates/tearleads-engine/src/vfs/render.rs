//! Document rendering, attachment entry naming, collision disambiguation, and
//! POSIX attribute projection helpers for [`crate::vfs`].

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use serde_json::{Map, Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections,
};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentSyncFailure, get_document,
};
use tearleads_core::hash::sha256_bytes;

use crate::crdt::document_shape::{
    DocumentRow, RawFieldValue, list_document_attachments, list_document_rows, read_document_kind,
    read_document_text, read_raw_structured_fields,
};
use crate::sync::hex_lower;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::{
    ResolvedNode, VFS_ROOT_INODE, VfsAttr, VfsEntryKind, VfsError, derive_vfs_inode,
    document_file_extension, is_writable_access, sanitize_vfs_name,
};

const DIR_MODE_RW: u32 = 0o040_700;
const DIR_MODE_RO: u32 = 0o040_500;
const FILE_MODE_RW: u32 = 0o100_600;
const FILE_MODE_RO: u32 = 0o100_400;

/// Produces a strictly safe `[A-Za-z0-9_-]` suffix from an untrusted entity ID
/// (falling back to a SHA-256 hex prefix whenever the ID contains unsafe chars
/// such as `/`, `\`, `.`, or control characters).
pub(super) fn safe_id_suffix(id: &str, max_len: usize) -> String {
    let is_safe = !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if is_safe {
        return id.get(..max_len).unwrap_or(id).to_owned();
    }
    let digest = hex_lower(&sha256_bytes(id.as_bytes()));
    digest.get(..max_len).unwrap_or(&digest).to_owned()
}

pub(super) fn short_id(id: &str) -> String {
    safe_id_suffix(id, 8)
}

pub(super) fn container_display_base(container: &ContainerRecord) -> String {
    let raw = container
        .display_name
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or(container.system_slot.as_deref())
        .unwrap_or("Untitled");
    sanitize_vfs_name(raw, &format!("folder-{}", short_id(&container.id)))
}

pub(super) fn document_file_base(doc: &DocumentProjectionRecord) -> String {
    let ext = document_file_extension(&doc.document_kind);
    let stem = sanitize_vfs_name(&doc.title, &format!("doc-{}", short_id(&doc.local_id)));
    let suffix = format!(".{ext}");
    if stem.to_ascii_lowercase().ends_with(&suffix) {
        stem
    } else {
        format!("{stem}{suffix}")
    }
}

pub(super) fn assign_unique_names<T, F, G>(
    items: Vec<T>,
    base_name: F,
    entity_id: G,
) -> Vec<(String, T)>
where
    F: Fn(&T) -> String,
    G: Fn(&T) -> &str,
{
    // Count collisions case-insensitively so sibling names never collide on
    // case-insensitive host filesystems (macOS APFS / Windows NTFS) during export.
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for item in &items {
        let key = base_name(item).to_ascii_lowercase();
        *counts.entry(key).or_insert(0) += 1;
    }
    let mut used: StringSet = StringSet::new();
    let mut result = Vec::with_capacity(items.len());
    for item in items {
        let base = base_name(&item);
        let key = base.to_ascii_lowercase();
        let id = entity_id(&item).to_owned();
        let candidate = if counts.get(&key).copied().unwrap_or(0) > 1 {
            disambiguate_name(&base, &short_id(&id))
        } else {
            base
        };
        let cand_key = candidate.to_ascii_lowercase();
        let final_name = if used.insert(cand_key) {
            candidate
        } else {
            let full = disambiguate_name(&candidate, &safe_id_suffix(&id, 16));
            used.insert(full.to_ascii_lowercase());
            full
        };
        result.push((final_name, item));
    }
    result
}

fn disambiguate_name(base: &str, suffix: &str) -> String {
    if let Some((stem, ext)) = base.rsplit_once('.')
        && !stem.is_empty()
        && !ext.is_empty()
    {
        return format!("{stem} ({suffix}).{ext}");
    }
    format!("{base} ({suffix})")
}

pub(super) fn list_live_attachment_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<Vec<AttachmentBlobProjectionRecord>, VfsError> {
    Ok(list_attachment_blob_projections(storage, local_id)?
        .into_iter()
        .filter(|p| p.detached_at.is_none())
        .collect())
}

pub(super) fn list_attachment_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &DocumentProjectionRecord,
) -> Result<Vec<(String, AttachmentBlobProjectionRecord)>, VfsError> {
    let live = list_live_attachment_projections(storage, &doc.local_id)?;
    let mut names_by_slot: tearleads_core::canonical::StringMap<String> =
        tearleads_core::canonical::StringMap::new();
    let reconstructed = reconstruct_document_from_storage(storage, "documents", &doc.local_id, 1)?;
    for att in list_document_attachments(&reconstructed.doc) {
        names_by_slot.insert(att.slot_id, att.name);
    }
    Ok(assign_unique_names(
        live,
        |proj| {
            let raw = names_by_slot
                .get(&proj.slot_id)
                .map_or(proj.slot_id.as_str(), String::as_str);
            let safe_fb = format!("att-{}", short_id(&proj.slot_id));
            sanitize_vfs_name(raw, &safe_fb)
        },
        |proj| proj.slot_id.as_str(),
    ))
}

pub(super) fn render_document_bytes<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_proj: &DocumentProjectionRecord,
) -> Result<Vec<u8>, VfsError> {
    let reconstructed =
        reconstruct_document_from_storage(storage, "documents", &doc_proj.local_id, 1)?;
    let doc = &reconstructed.doc;
    let kind = read_document_kind(doc);
    match kind.as_str() {
        "note" => Ok(read_document_text(doc).into_bytes()),
        "env" | "env_file" => Ok(render_env_bytes(
            &kind,
            &list_document_rows(doc),
            &read_raw_structured_fields(doc),
            &read_document_text(doc),
        )),
        _ => {
            let fields = raw_fields_to_json(read_raw_structured_fields(doc));
            let rows: Vec<Value> = list_document_rows(doc)
                .into_iter()
                .map(|r| {
                    let row_fields: serde_json::Map<String, Value> = r
                        .fields
                        .into_iter()
                        .map(|(k, v)| (k, Value::String(v)))
                        .collect();
                    json!({ "id": r.id, "fields": row_fields })
                })
                .collect();
            let attachments: Vec<Value> = list_document_attachments(doc)
                .into_iter()
                .map(|a| {
                    json!({
                        "slotId": a.slot_id,
                        "name": a.name,
                        "mimeType": a.mime_type,
                        "byteLength": a.byte_length,
                    })
                })
                .collect();
            let payload = json!({
                "kind": kind,
                "localId": doc_proj.local_id,
                "title": doc_proj.title,
                "text": read_document_text(doc),
                "fields": fields,
                "rows": rows,
                "attachments": attachments,
            });
            serde_json::to_vec_pretty(&payload)
                .map_err(|err| VfsError::Render(format!("JSON render failed: {err}")))
        }
    }
}

fn render_env_bytes(
    kind: &str,
    rows: &[DocumentRow],
    fields: &tearleads_core::canonical::StringMap<RawFieldValue>,
    text: &str,
) -> Vec<u8> {
    if kind == "env_file" && !rows.is_empty() {
        let mut out = String::new();
        for row in rows {
            let key = row.fields.get("key").map_or("", String::as_str).trim();
            let val = row.fields.get("value").map_or("", String::as_str);
            if is_safe_env_key(key) {
                out.push_str(key);
                out.push('=');
                out.push_str(&format_env_value(val));
                out.push('\n');
            }
        }
        return out.into_bytes();
    }
    let has_kv_fields = fields
        .keys()
        .any(|k| !(kind == "env_file" && k == "fileName"));
    if !has_kv_fields {
        return text.as_bytes().to_vec();
    }
    let mut out = String::new();
    for (k, v) in fields {
        if kind == "env_file" && k == "fileName" {
            continue;
        }
        if let RawFieldValue::String(s) = v
            && is_safe_env_key(k)
        {
            out.push_str(k);
            out.push('=');
            out.push_str(&format_env_value(s));
            out.push('\n');
        }
    }
    out.into_bytes()
}

fn is_safe_env_key(key: &str) -> bool {
    let mut bytes = key.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn format_env_value(value: &str) -> String {
    let needs_quoting = value.contains(['\n', '\r', '"', '\'', '$', '`', '\\', '#'])
        || value.starts_with(char::is_whitespace)
        || value.ends_with(char::is_whitespace);
    if !needs_quoting {
        return value.to_owned();
    }
    let mut escaped = String::with_capacity(value.len() + 2);
    escaped.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '$' => escaped.push_str("\\$"),
            '`' => escaped.push_str("\\`"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            other => escaped.push(other),
        }
    }
    escaped.push('"');
    escaped
}

fn raw_fields_to_json(raw: tearleads_core::canonical::StringMap<RawFieldValue>) -> Value {
    let mut map = Map::new();
    for (k, v) in raw {
        let jv = match v {
            RawFieldValue::Null | RawFieldValue::Other => Value::Null,
            RawFieldValue::String(s) | RawFieldValue::NonString(s) => Value::String(s),
            RawFieldValue::Bool(b) => Value::Bool(b),
            RawFieldValue::Integer(n) => Value::from(n),
            RawFieldValue::Float(f) => Value::from(f),
        };
        map.insert(k, jv);
    }
    Value::Object(map)
}

pub(super) fn attr_for_node<S: StoragePort + ?Sized>(
    storage: &mut S,
    node: &ResolvedNode,
) -> Result<VfsAttr, VfsError> {
    match node {
        ResolvedNode::Root => Ok(VfsAttr {
            inode: VFS_ROOT_INODE,
            kind: VfsEntryKind::Directory,
            size: 0,
            mode: DIR_MODE_RO,
            writable: false,
            updated_at: String::new(),
            entity_id: "root".to_owned(),
        }),
        ResolvedNode::Container(c) => {
            let writable = is_writable_access(&c.effective_access_level);
            Ok(VfsAttr {
                inode: derive_vfs_inode("container", &c.id),
                kind: VfsEntryKind::Directory,
                size: 0,
                mode: if writable { DIR_MODE_RW } else { DIR_MODE_RO },
                writable,
                updated_at: c.local_updated_at.clone(),
                entity_id: c.id.clone(),
            })
        }
        ResolvedNode::Document {
            parent_writable,
            doc,
        } => {
            let bytes = render_document_bytes(storage, doc)?;
            let doc_writable =
                get_document(storage, "documents", &doc.local_id)?.is_some_and(|row| {
                    row.document_id.as_deref().is_some_and(|id| !id.is_empty())
                        && !row.snapshot_end_version.is_empty()
                        && is_writable_access(&row.effective_access_level)
                        && !matches!(row.sync_failure, DocumentSyncFailure::RemotelyPurged { .. })
                });
            let writable = *parent_writable && doc_writable && doc.document_kind == "note";
            Ok(VfsAttr {
                inode: derive_vfs_inode("document", &doc.local_id),
                kind: VfsEntryKind::File,
                size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                mode: if writable { FILE_MODE_RW } else { FILE_MODE_RO },
                writable,
                updated_at: doc.updated_at.clone(),
                entity_id: doc.local_id.clone(),
            })
        }
        ResolvedNode::AttachmentDir { doc } => Ok(VfsAttr {
            inode: derive_vfs_inode("attachments", &doc.local_id),
            kind: VfsEntryKind::Directory,
            size: 0,
            mode: DIR_MODE_RO,
            writable: false,
            updated_at: doc.updated_at.clone(),
            entity_id: format!("{}:attachments", doc.local_id),
        }),
        ResolvedNode::AttachmentFile { doc, proj } => {
            let entity = format!("{}:{}", doc.local_id, proj.slot_id);
            Ok(VfsAttr {
                inode: derive_vfs_inode("attachment", &entity),
                kind: VfsEntryKind::File,
                size: u64::try_from(proj.byte_length).unwrap_or(0),
                mode: FILE_MODE_RO,
                writable: false,
                updated_at: proj.updated_at.clone(),
                entity_id: entity,
            })
        }
    }
}
