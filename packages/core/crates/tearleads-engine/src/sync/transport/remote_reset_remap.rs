//! Pre-hydrated replacement folding, container-metadata remapping, and
//! archived canonical self-contact `local_id` remapping for
//! [`crate::sync::transport::remote_reset::clear_remote_sync_state`].

use loro::{LoroDoc, LoroValue};
use tearleads_client::ports::{RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::calendar::delete_document_calendar;
use tearleads_client::repos::documents::delete_contact_projection;
use tearleads_client::repos::search::delete_document_search_entry;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::crdt::{encode_version_vector, export_full_history_snapshot};
use crate::materializer::{
    DocumentMaterializationInput, delete_document_projections, materialize_document_projections,
};
use crate::sync::SyncError;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::transport::remote_reset_plans::{
    import_history_blobs_into_doc, load_record_history_blobs,
};
use crate::sync::transport::remote_reset_scope::{
    CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND, col_text,
};

#[derive(Debug, Clone, Default)]
pub(in crate::sync) enum MergedIconPatch {
    #[default]
    Unchanged,
    Clear,
    Set(String),
}

#[derive(Debug, Clone, Default)]
pub(in crate::sync) struct MergedContainerMetadataProjection {
    pub(in crate::sync) name: Option<String>,
    pub(in crate::sync) icon: MergedIconPatch,
}

pub(in crate::sync) fn find_existing_replacement_container_ids<S: StoragePort + ?Sized>(
    tx: &mut S,
    replacement_organization_id: &str,
    target_ids: &[String],
) -> Result<StringSet, SyncError> {
    let mut existing = StringSet::new();
    for chunk in target_ids.chunks(200) {
        if chunk.is_empty() {
            continue;
        }
        let placeholders = (1..=chunk.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let bindings = chunk.iter().cloned().map(SqlValue::Text).collect();
        let res = tx.exec(&SqlQuery {
            sql: format!(
                r#"SELECT "id", "organization_id" FROM "containers" WHERE "id" IN ({placeholders})"#
            ),
            bindings,
        })?;
        for row in &res.rows {
            let Some(cid) = col_text(row, "id") else {
                continue;
            };
            let oid = col_text(row, "organization_id").unwrap_or_default();
            if oid != replacement_organization_id {
                return Err(SyncError::Protocol(format!(
                    "Replacement container id {cid} collided with another organization"
                )));
            }
            let _ = existing.insert(cid);
        }
    }
    Ok(existing)
}

fn persist_merged_checkpoint<S, R>(
    tx: &mut S,
    rng: &mut R,
    app_kind: &str,
    existing_local_id: &str,
    old_local_id: &str,
    now_iso: &str,
) -> Result<Option<LoroDoc>, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let old_blobs = load_record_history_blobs(tx, app_kind, old_local_id)?;
    if old_blobs.is_empty() {
        return Ok(None);
    }
    let existing_blobs = load_record_history_blobs(tx, app_kind, existing_local_id)?;
    let doc = LoroDoc::new();
    import_history_blobs_into_doc(&doc, &existing_blobs)?;
    import_history_blobs_into_doc(&doc, &old_blobs)?;
    let snapshot_bytes =
        export_full_history_snapshot(&doc).map_err(|e| SyncError::Crypto(e.to_string()))?;
    let snapshot_b64 = encode_canonical_base64(&snapshot_bytes);
    let end_vv = encode_version_vector(&doc);
    let rev1 = random_uuid_v4(rng)?;
    let rev2 = random_uuid_v4(rng)?;
    tx.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_history_checkpoints"
                ("app_kind", "local_id", "snapshot", "end_version_vector", "revision", "updated_at")
                VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                ON CONFLICT("app_kind", "local_id") DO UPDATE SET
                  "snapshot" = excluded."snapshot",
                  "end_version_vector" = excluded."end_version_vector",
                  "revision" = ?7,
                  "updated_at" = excluded."updated_at""#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(existing_local_id.to_owned()),
            SqlValue::Text(snapshot_b64),
            SqlValue::Text(end_vv.clone()),
            SqlValue::Text(rev1),
            SqlValue::Text(now_iso.to_owned()),
            SqlValue::Text(rev2),
        ],
    })?;
    let next_salt = random_uuid_v4(rng)?;
    tx.exec(&SqlQuery {
        sql: r#"UPDATE "documents"
                SET "snapshot_end_version" = ?1, "peer_salt" = ?2, "updated_at" = ?3
                WHERE "app_kind" = ?4 AND "local_id" = ?5"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(end_vv),
            SqlValue::Text(next_salt),
            SqlValue::Text(now_iso.to_owned()),
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(existing_local_id.to_owned()),
        ],
    })?;
    Ok(Some(doc))
}

fn read_merged_container_metadata(doc: &LoroDoc) -> MergedContainerMetadataProjection {
    let map = doc.get_map("container");
    let name = match map.get("name").and_then(|v| v.into_value().ok()) {
        Some(LoroValue::String(s)) if !s.trim().is_empty() => Some((*s).clone()),
        _ => None,
    };
    let icon = match map.get("icon").and_then(|v| v.into_value().ok()) {
        Some(LoroValue::String(s)) => {
            if s.is_empty() {
                MergedIconPatch::Clear
            } else {
                MergedIconPatch::Set((*s).clone())
            }
        }
        _ => MergedIconPatch::Unchanged,
    };
    MergedContainerMetadataProjection { name, icon }
}

pub(in crate::sync) fn reset_metadata_rows_with_replacement<S, R>(
    tx: &mut S,
    rng: &mut R,
    existing_replacement_container_ids: Option<&StringSet>,
    local_ids: &[String],
    replacement_container_ids: &StringMap<String>,
    now_iso: &str,
) -> Result<StringMap<MergedContainerMetadataProjection>, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut merged = StringMap::new();
    let mut merged_old_ids = Vec::new();
    let mut remapped_ids = Vec::new();
    for lid in local_ids {
        let target_id = replacement_container_ids.get(lid).unwrap_or(lid);
        if existing_replacement_container_ids.is_some_and(|set| set.contains(target_id)) {
            if let Some(doc) = persist_merged_checkpoint(
                tx,
                rng,
                CONTAINER_METADATA_APP_KIND,
                target_id,
                lid,
                now_iso,
            )? {
                let _ = merged.insert(target_id.clone(), read_merged_container_metadata(&doc));
            }
            merged_old_ids.push(lid.clone());
        } else {
            remapped_ids.push(lid.clone());
        }
    }
    for lid in &merged_old_ids {
        for table in [
            "document_history_updates",
            "document_history_checkpoints",
            "document_verified_attribution",
            "documents",
        ] {
            tx.exec(&SqlQuery {
                sql: format!(r#"DELETE FROM "{table}" WHERE "app_kind" = ?1 AND "local_id" = ?2"#),
                bindings: vec![
                    SqlValue::Text(CONTAINER_METADATA_APP_KIND.to_owned()),
                    SqlValue::Text(lid.clone()),
                ],
            })?;
        }
    }
    for batch in remapped_ids.chunks(50) {
        let next_salt = random_uuid_v4(rng)?;
        remap_metadata_batch(tx, batch, replacement_container_ids, &next_salt, now_iso)?;
    }
    Ok(merged)
}

fn remap_metadata_batch<S: StoragePort + ?Sized>(
    tx: &mut S,
    batch: &[String],
    replacement_container_ids: &StringMap<String>,
    peer_salt: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    if batch.is_empty() {
        return Ok(());
    }
    let mut case_parts = Vec::with_capacity(batch.len());
    let mut bindings = Vec::with_capacity(batch.len() * 3 + 3);
    for old_id in batch {
        let next_id = replacement_container_ids.get(old_id).unwrap_or(old_id);
        let match_idx = bindings.len() + 1;
        bindings.push(SqlValue::Text(old_id.clone()));
        let target_idx = bindings.len() + 1;
        bindings.push(SqlValue::Text(next_id.clone()));
        case_parts.push(format!("WHEN ?{match_idx} THEN ?{target_idx}"));
    }
    let case_expr = format!(
        r#"CASE "local_id" {} ELSE "local_id" END"#,
        case_parts.join(" ")
    );
    let p_now = bindings.len() + 1;
    bindings.push(SqlValue::Text(now_iso.to_owned()));
    let p_kind = bindings.len() + 1;
    bindings.push(SqlValue::Text(CONTAINER_METADATA_APP_KIND.to_owned()));
    let mut in_parts = Vec::with_capacity(batch.len());
    for old_id in batch {
        let p = bindings.len() + 1;
        bindings.push(SqlValue::Text(old_id.clone()));
        in_parts.push(format!("?{p}"));
    }
    let in_clause = in_parts.join(", ");
    let mut doc_bindings = bindings.clone();
    let p_salt = doc_bindings.len() + 1;
    doc_bindings.push(SqlValue::Text(peer_salt.to_owned()));
    tx.exec(&SqlQuery {
        sql: format!(
            r#"UPDATE "documents" SET
               "access_epoch" = 1, "access_state_hash" = NULL, "committed_version" = NULL,
               "content_key_bundle" = NULL, "document_id" = NULL, "document_kek_targets" = NULL,
               "document_manifest_bundle" = NULL, "last_commit_lsn" = NULL, "pull_continuation" = NULL,
               "sync_failure_code" = NULL, "sync_failure_message" = NULL, "sync_failure_attempted_at" = NULL,
               "peer_salt" = ?{p_salt}, "local_id" = {case_expr}, "recovery_document_id" = {case_expr}, "updated_at" = ?{p_now}
               WHERE "app_kind" = ?{p_kind} AND "local_id" IN ({in_clause})"#
        ),
        bindings: doc_bindings,
    })?;
    for table in ["document_history_checkpoints", "document_history_updates"] {
        tx.exec(&SqlQuery {
            sql: format!(
                r#"UPDATE "{table}" SET "local_id" = {case_expr}
                   WHERE "app_kind" = ?{p_kind} AND "local_id" IN ({in_clause})"#
            ),
            bindings: bindings.clone(),
        })?;
    }
    Ok(())
}

pub(in crate::sync) fn merge_pre_hydrated_replacement_documents<S, R>(
    tx: &mut S,
    rng: &mut R,
    replacement_organization_id: &str,
    document_recovery_ids: &StringMap<String>,
    now_iso: &str,
) -> Result<StringMap<String>, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut merged_targets = StringMap::new();
    let derived_ids: Vec<String> =
        tearleads_core::canonical::StringSet::from_iter(document_recovery_ids.values().cloned())
            .into_iter()
            .collect();
    if derived_ids.is_empty() {
        return Ok(merged_targets);
    }
    let mut existing_by_doc_id: StringMap<(String, Option<String>, Option<String>)> =
        StringMap::new();
    for chunk in derived_ids.chunks(200) {
        let placeholders = (1..=chunk.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let bindings = chunk.iter().cloned().map(SqlValue::Text).collect();
        let res = tx.exec(&SqlQuery {
            sql: format!(
                r#"SELECT d."document_id", d."local_id", p."organization_id", p."container_id", p."icon"
                   FROM "documents" d
                   LEFT JOIN "document_projection" p ON p."local_id" = d."local_id"
                   WHERE d."app_kind" = 'documents' AND d."document_id" IN ({placeholders})"#
            ),
            bindings,
        })?;
        for row in &res.rows {
            let (Some(doc_id), Some(local_id)) =
                (col_text(row, "document_id"), col_text(row, "local_id"))
            else {
                continue;
            };
            if let Some(oid) = col_text(row, "organization_id")
                && oid != replacement_organization_id
            {
                return Err(SyncError::Protocol(format!(
                    "Replacement document id {doc_id} collided with another organization"
                )));
            }
            let container_id = col_text(row, "container_id");
            let icon = col_text(row, "icon");
            let _ = existing_by_doc_id.insert(doc_id, (local_id, container_id, icon));
        }
    }

    for (old_local_id, target_doc_id) in document_recovery_ids {
        let Some((existing_local_id, container_id, icon)) = existing_by_doc_id.get(target_doc_id)
        else {
            continue;
        };
        if existing_local_id == old_local_id {
            continue;
        }
        if let Some(merged_doc) = persist_merged_checkpoint(
            tx,
            rng,
            DOCUMENTS_APP_KIND,
            existing_local_id,
            old_local_id,
            now_iso,
        )? {
            let _ = materialize_document_projections(
                tx,
                &merged_doc,
                &DocumentMaterializationInput {
                    local_id: existing_local_id,
                    document_id: Some(target_doc_id.as_str()),
                    container_id: container_id.as_deref(),
                    organization_id: Some(replacement_organization_id),
                    icon: icon.as_deref(),
                    updated_at: now_iso,
                },
            )?;
        }
        delete_folded_old_document_rows(tx, old_local_id)?;
        let _ = merged_targets.insert(old_local_id.clone(), existing_local_id.clone());
    }
    Ok(merged_targets)
}

fn delete_folded_old_document_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    old_local_id: &str,
) -> Result<(), SyncError> {
    delete_document_projections(tx, old_local_id)?;
    tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "document_recorded_attachment_slots" WHERE "app_kind" = ?1 AND "local_id" = ?2"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(DOCUMENTS_APP_KIND.to_owned()),
            SqlValue::Text(old_local_id.to_owned()),
        ],
    })?;
    for table in [
        "blob_verified_attribution",
        "document_attachment_blob_projection",
        "document_avatar_projection",
        "document_pending_attachments",
    ] {
        tx.exec(&SqlQuery {
            sql: format!(r#"DELETE FROM "{table}" WHERE "local_id" = ?1"#),
            bindings: vec![SqlValue::Text(old_local_id.to_owned())],
        })?;
    }
    for table in [
        "document_history_updates",
        "document_history_checkpoints",
        "document_verified_attribution",
        "documents",
    ] {
        tx.exec(&SqlQuery {
            sql: format!(r#"DELETE FROM "{table}" WHERE "app_kind" = ?1 AND "local_id" = ?2"#),
            bindings: vec![
                SqlValue::Text(DOCUMENTS_APP_KIND.to_owned()),
                SqlValue::Text(old_local_id.to_owned()),
            ],
        })?;
    }
    Ok(())
}

pub(in crate::sync) fn remap_archived_canonical_document_local_ids<S: StoragePort + ?Sized>(
    tx: &mut S,
    document_local_id_remaps: &StringMap<String>,
    merged_document_targets: Option<&StringMap<String>>,
) -> Result<StringMap<String>, SyncError> {
    let mut effective = merged_document_targets.cloned().unwrap_or_default();
    for (old_local_id, next_local_id) in document_local_id_remaps {
        if effective.contains_key(old_local_id) || old_local_id == next_local_id {
            continue;
        }
        let _ = delete_document_search_entry(tx, old_local_id)?;
        delete_document_calendar(tx, old_local_id)?;
        delete_contact_projection(tx, old_local_id)?;
        for table in [
            "documents",
            "document_history_checkpoints",
            "document_history_updates",
            "document_recorded_attachment_slots",
            "document_verified_attribution",
        ] {
            tx.exec(&SqlQuery {
                sql: format!(
                    r#"UPDATE "{table}" SET "local_id" = ?1 WHERE "app_kind" = ?2 AND "local_id" = ?3"#
                ),
                bindings: vec![
                    SqlValue::Text(next_local_id.clone()),
                    SqlValue::Text(DOCUMENTS_APP_KIND.to_owned()),
                    SqlValue::Text(old_local_id.clone()),
                ],
            })?;
        }
        for table in [
            "blob_verified_attribution",
            "document_projection",
            "document_projection_text",
            "document_avatar_projection",
            "document_attachment_blob_projection",
            "document_pending_attachments",
        ] {
            tx.exec(&SqlQuery {
                sql: format!(r#"UPDATE "{table}" SET "local_id" = ?1 WHERE "local_id" = ?2"#),
                bindings: vec![
                    SqlValue::Text(next_local_id.clone()),
                    SqlValue::Text(old_local_id.clone()),
                ],
            })?;
        }
        let _ = effective.insert(old_local_id.clone(), next_local_id.clone());
    }
    Ok(effective)
}
