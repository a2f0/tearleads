//! Enriched container summary encoding (`primaryDocumentId`, `syncState`) with
//! ID-scoped chunked SQL queries, strict error propagation, and fingerprint-keyed
//! caching of container-metadata Loro reads.

use std::collections::BTreeSet;

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_core::canonical::StringMap;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;

use crate::commands_query_scope::{sql_placeholders, sql_str, sql_u64};
use crate::session_state::{ContainerPrimaryDocCache, PrimaryDocCacheLookup};

/// Materialized container sync badge classification shared by JSON and Protobuf encoders.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ContainerSyncStateKind {
    LocalOnly,
    Pending,
    Synced,
    Blocked,
}

impl ContainerSyncStateKind {
    #[cfg(test)]
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::LocalOnly => "local-only",
            Self::Pending => "pending",
            Self::Synced => "synced",
            Self::Blocked => "blocked",
        }
    }
}

/// Enriched container summary computed once from SQLite + primary-doc Loro cache.
pub(crate) struct EnrichedContainerSummary<'a> {
    pub(crate) record: &'a ContainerRecord,
    pub(crate) claimed_system_slot: Option<String>,
    pub(crate) primary_document_id: Option<String>,
    pub(crate) sync_state: ContainerSyncStateKind,
}

#[cfg(test)]
fn encode_container_summary_with(
    c: &ContainerRecord,
    primary_document_id: Option<&str>,
    sync_state: &str,
) -> Value {
    json!({
        "id": c.id,
        "organizationId": c.organization_id,
        "parentId": c.parent_id,
        "metadataDocumentId": c.metadata_document_id,
        "displayName": c.display_name,
        "icon": c.icon,
        "systemSlot": c.system_slot,
        "effectiveAccessLevel": c.effective_access_level,
        "rootLaneMember": c.root_lane_member,
        "localCreatedAt": c.local_created_at,
        "localUpdatedAt": c.local_updated_at,
        "serverCreatedAt": c.server_created_at,
        "serverUpdatedAt": c.server_updated_at,
        "primaryDocumentId": primary_document_id,
        "syncState": sync_state,
    })
}

fn read_container_primary_document_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<String>, (&'static str, String)> {
    let rec = match reconstruct_document_from_storage(
        storage,
        CONTAINER_METADATA_APP_KIND,
        container_id,
        1,
    ) {
        Ok(rec) => rec,
        Err(SyncError::Repo(RepoError::Storage(err))) => {
            return Err(("repo_error", err.to_string()));
        }
        Err(_) => return Ok(None),
    };
    if rec.checkpoint.is_none() && rec.tail_rows.is_empty() {
        return Ok(None);
    }
    let map = rec.doc.get_map("container");
    match map.get("primaryDocumentId") {
        Some(loro::ValueOrContainer::Value(loro::LoroValue::String(s))) if !s.trim().is_empty() => {
            Ok(Some((*s).clone()))
        }
        _ => Ok(None),
    }
}

struct ContainerMetaRow {
    sync_failure: bool,
    snapshot_end_version: String,
    checkpoint_revision: Option<String>,
}

struct ContainerBatchMeta {
    blocked_ids: BTreeSet<String>,
    pending_intent_ids: BTreeSet<String>,
    pending_meta_ids: BTreeSet<String>,
    tail_stats: StringMap<(u64, String)>,
    meta_rows: StringMap<ContainerMetaRow>,
    role_claims: StringMap<String>,
}

/// Reads the stored metadata document of each folder, and the role that a listing
/// claims for it, in one statement.
fn load_container_meta_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
    ph: &str,
    bindings: Vec<SqlValue>,
    meta_rows: &mut StringMap<ContainerMetaRow>,
    role_claims: &mut StringMap<String>,
) -> Result<(), (&'static str, String)> {
    let docs_res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT c.id, r.system_slot AS claimed_slot, d.local_id,
                          d.sync_failure_code, d.snapshot_end_version,
                          cp.revision AS cp_rev
                   FROM "containers" c
                   LEFT JOIN "container_role_claims" r ON r.container_id = c.id
                   LEFT JOIN "documents" d
                     ON d.app_kind = 'container-metadata' AND d.local_id = c.id
                   LEFT JOIN "document_history_checkpoints" cp
                     ON cp.app_kind = d.app_kind AND cp.local_id = d.local_id
                   WHERE c.id IN ({ph})"#
            ),
            bindings,
        })
        .map_err(crate::cmd_errors::repo_err)?;
    for row in &docs_res.rows {
        if let (Some(id), Some(slot)) = (sql_str(row, "id"), sql_str(row, "claimed_slot")) {
            role_claims.insert(id, slot);
        }
        if let Some(lid) = sql_str(row, "local_id") {
            meta_rows.insert(
                lid,
                ContainerMetaRow {
                    sync_failure: sql_str(row, "sync_failure_code").is_some(),
                    snapshot_end_version: sql_str(row, "snapshot_end_version").unwrap_or_default(),
                    checkpoint_revision: sql_str(row, "cp_rev"),
                },
            );
        }
    }
    Ok(())
}

#[inline(never)]
fn load_container_batch_meta<S: StoragePort + ?Sized>(
    storage: &mut S,
    ids: &[String],
) -> Result<ContainerBatchMeta, (&'static str, String)> {
    let mut blocked_ids = BTreeSet::new();
    let mut pending_intent_ids = BTreeSet::new();
    let mut pending_meta_ids = BTreeSet::new();
    let mut tail_stats: StringMap<(u64, String)> = StringMap::new();
    let mut meta_rows: StringMap<ContainerMetaRow> = StringMap::new();
    let mut role_claims: StringMap<String> = StringMap::new();

    for chunk in ids.chunks(200) {
        let ph = sql_placeholders(chunk.len());
        let bindings: Vec<SqlValue> = chunk.iter().map(|s| SqlValue::Text(s.clone())).collect();

        let intents_res = storage
            .exec(&SqlQuery {
                sql: format!(
                    r#"SELECT subject_id, sync_status FROM "local_intents"
                       WHERE lane IN ('container.create', 'container.move')
                         AND subject_id IN ({ph})"#
                ),
                bindings: bindings.clone(),
            })
            .map_err(crate::cmd_errors::repo_err)?;
        for row in &intents_res.rows {
            if let (Some(sid), Some(st)) = (sql_str(row, "subject_id"), sql_str(row, "sync_status"))
            {
                match st.as_str() {
                    "blocked" | "denied" | "unavailable" => {
                        blocked_ids.insert(sid);
                    }
                    "pending" => {
                        pending_intent_ids.insert(sid);
                    }
                    _ => {}
                }
            }
        }

        let updates_res = storage
            .exec(&SqlQuery {
                sql: format!(
                    r#"SELECT local_id,
                              SUM(CASE WHEN update_id IS NOT NULL THEN 1 ELSE 0 END) AS queued_cnt,
                              COUNT(*) AS tail_cnt,
                              MAX(id) AS max_id
                       FROM "document_history_updates"
                       WHERE app_kind = 'container-metadata'
                         AND local_id IN ({ph})
                       GROUP BY local_id"#
                ),
                bindings: bindings.clone(),
            })
            .map_err(crate::cmd_errors::repo_err)?;
        for row in &updates_res.rows {
            if let Some(lid) = sql_str(row, "local_id") {
                if sql_u64(row, "queued_cnt") > 0 {
                    pending_meta_ids.insert(lid.clone());
                }
                let tail_cnt = sql_u64(row, "tail_cnt");
                let max_id = sql_str(row, "max_id").unwrap_or_default();
                tail_stats.insert(lid, (tail_cnt, max_id));
            }
        }

        load_container_meta_rows(storage, &ph, bindings, &mut meta_rows, &mut role_claims)?;
    }

    Ok(ContainerBatchMeta {
        blocked_ids,
        pending_intent_ids,
        pending_meta_ids,
        tail_stats,
        meta_rows,
        role_claims,
    })
}

/// Computes `primaryDocumentId` and [`ContainerSyncStateKind`] for a batch of
/// containers using ID-scoped chunked SQL queries (no full-table scans), strict
/// SQL error propagation, and a fingerprint-keyed primary-doc cache.
#[inline(never)]
pub(crate) fn build_container_summaries<'a, S: StoragePort + ?Sized>(
    storage: &mut S,
    containers: &'a [ContainerRecord],
    cache: &mut ContainerPrimaryDocCache,
) -> Result<Vec<EnrichedContainerSummary<'a>>, (&'static str, String)> {
    if containers.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = containers.iter().map(|c| c.id.clone()).collect();
    let batch = load_container_batch_meta(storage, &ids)?;

    let mut out = Vec::with_capacity(containers.len());
    for c in containers {
        let meta = batch.meta_rows.get(&c.id);
        let tail = batch.tail_stats.get(&c.id);
        let has_history = meta.is_some_and(|m| m.checkpoint_revision.is_some())
            || tail.is_some_and(|(cnt, _)| *cnt > 0);
        let primary_document_id = if has_history {
            let fp = format!(
                "{}|{}|{}|{}",
                meta.map_or("", |m| m.snapshot_end_version.as_str()),
                meta.and_then(|m| m.checkpoint_revision.as_deref())
                    .unwrap_or(""),
                tail.map_or(0, |(cnt, _)| *cnt),
                tail.map_or("", |(_, max_id)| max_id.as_str()),
            );
            match cache.get(&c.id, &fp) {
                PrimaryDocCacheLookup::Hit(cached) => cached.map(str::to_owned),
                PrimaryDocCacheLookup::Miss => {
                    let decoded = read_container_primary_document_id(storage, &c.id)?;
                    cache.insert(c.id.clone(), fp, decoded.clone());
                    decoded
                }
            }
        } else {
            None
        };
        let has_meta_failure = meta.is_some_and(|m| m.sync_failure);
        let has_remote_backing = c.server_created_at.is_some() || c.metadata_document_id.is_some();
        let sync_state = if batch.blocked_ids.contains(&c.id) || has_meta_failure {
            ContainerSyncStateKind::Blocked
        } else if !has_remote_backing {
            // Unsynced containers without a queued structural intent remain
            // "local-only" even when their local container-metadata CRDT has
            // outbox rows (e.g. device-first system slots created with
            // deferRemoteSync: true before auth promotion).
            if batch.pending_intent_ids.contains(&c.id) {
                ContainerSyncStateKind::Pending
            } else {
                ContainerSyncStateKind::LocalOnly
            }
        } else if batch.pending_intent_ids.contains(&c.id) || batch.pending_meta_ids.contains(&c.id)
        {
            ContainerSyncStateKind::Pending
        } else {
            ContainerSyncStateKind::Synced
        };
        out.push(EnrichedContainerSummary {
            record: c,
            claimed_system_slot: batch.role_claims.get(&c.id).cloned(),
            primary_document_id,
            sync_state,
        });
    }
    Ok(out)
}

/// JSON encoder wrapper over [`build_container_summaries`].
#[inline(never)]
#[cfg(test)]
pub(crate) fn encode_container_summaries<S: StoragePort + ?Sized>(
    storage: &mut S,
    containers: &[ContainerRecord],
    cache: &mut ContainerPrimaryDocCache,
) -> Result<Vec<Value>, (&'static str, String)> {
    let summaries = build_container_summaries(storage, containers, cache)?;
    Ok(summaries
        .into_iter()
        .map(|item| {
            encode_container_summary_with(
                item.record,
                item.primary_document_id.as_deref(),
                item.sync_state.as_str(),
            )
        })
        .collect())
}
