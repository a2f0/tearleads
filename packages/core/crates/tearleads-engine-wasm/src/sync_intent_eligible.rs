//! Eligibility selector for local container reconciliation and pending local
//! outbox intents (`sync_intent_lanes`).

use serde_json::Value;
use tearleads_client::backup::table::parse_iso_timestamp_ms;
use tearleads_client::ports::{HttpMethod, HttpRequest, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, get_container_tombstone, list_all_containers,
};
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::documents::record_document_create_target;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync_intent_lanes::ReplayWorkItem;
use crate::sync_intent_reconcile::{listed_group_names_roots, waits_for_listed_role};
use crate::sync_intent_select::MAX_INTENT_SCAN;
use crate::sync_runtime::WasmSyncRuntime;

pub(crate) enum SelectedIntent {
    Run(Box<ReplayWorkItem>),
    WaitParentListing {
        parent_id: String,
        cooldown_retry_at: Option<u64>,
    },
    RetryCooldown {
        retry_at_ms: u64,
    },
    None,
}

/// Returns `true` when `container_id` still owns an unsynced `container.create`
/// intent (`sync_status <> 'synced'`), so child creates, moves, placements,
/// document creates, and metadata syncs hold off until adoption verifies the
/// folder (`ContainerCreateAdoption.tla::NoWriteIntoUnadoptedFolder`).
pub(crate) fn has_unsynced_container_create_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<bool, SyncError> {
    Ok(
        get_local_intent(storage, LocalIntentLane::ContainerCreate, container_id)?
            .is_some_and(|i| !matches!(i.sync_status, LocalIntentSyncStatus::Synced)),
    )
}

fn select_create_intent<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    now_ms: u64,
    waiting_parent: &mut Option<String>,
    cooldown_retry_at: &mut Option<u64>,
    expired_retry: &mut Option<LocalIntentRecord>,
) -> Result<Option<LocalIntentRecord>, SyncError> {
    let engine = &runtime.engine;
    for intent in list_local_intents_by_lane_status_bounded(
        storage,
        LocalIntentLane::ContainerCreate,
        LocalIntentSyncStatus::Pending,
        MAX_INTENT_SCAN,
    )? {
        let subject_hydrated = if let Some(ctr) = get_container(storage, &intent.subject_id)? {
            if engine.is_organization_sync_blocked(&ctr.organization_id)
                || waits_for_listed_role(storage, &ctr, &intent.target_container_id)?
            {
                continue;
            }
            ctr.server_created_at.is_some()
        } else if get_container_tombstone(storage, &intent.subject_id)?
            .is_some_and(|t| !t.cleared && t.reason == TombstoneReason::AccessRevoked)
        {
            // LocalWorkSurvives: preserve pending creates quarantined under an
            // AccessRevoked fence (e.g. ancestor revocation) without spinning.
            continue;
        } else {
            false
        };
        match &intent.hold {
            LocalIntentHold::Held { kind, .. }
                if kind == "slot_taken" || kind == "path_too_deep" =>
            {
                continue;
            }
            LocalIntentHold::Held { kind, since } if kind == "awaiting_parent_listing" => {
                let lane_id = format!("parent:{}", intent.target_container_id);
                let checked = storage
                    .exec(&SqlQuery {
                        sql: r#"SELECT checked_at FROM "container_sync_watermarks"
                                WHERE lane_kind = 'container_parent' AND lane_id = ?1 LIMIT 1"#
                            .to_owned(),
                        bindings: vec![SqlValue::Text(lane_id)],
                    })?
                    .rows
                    .first()
                    .and_then(|r| match r.columns.get("checked_at") {
                        Some(SqlValue::Text(s)) => Some(s.clone()),
                        _ => None,
                    });
                let checked_before_hold = checked.as_deref().is_none_or(|c| {
                    match (parse_iso_timestamp_ms(c), parse_iso_timestamp_ms(since)) {
                        (Some(cm), Some(sm)) => cm < sm,
                        _ => c < since.as_str(),
                    }
                });
                if checked_before_hold {
                    if waiting_parent.is_none() {
                        *waiting_parent = Some(intent.target_container_id.clone());
                    }
                    continue;
                }
            }
            _ => {}
        }
        if !subject_hydrated
            && (get_container(storage, &intent.target_container_id)?
                .is_some_and(|p| p.server_created_at.is_none())
                || has_unsynced_container_create_intent(storage, &intent.target_container_id)?)
        {
            continue;
        }
        if let Some(retry_after_ms) = runtime.adoption_retry_until_ms(&intent.subject_id) {
            if now_ms < retry_after_ms {
                *cooldown_retry_at =
                    Some(cooldown_retry_at.map_or(retry_after_ms, |prev| prev.min(retry_after_ms)));
            } else if expired_retry.is_none() {
                *expired_retry = Some(intent);
            }
            continue;
        }
        return Ok(Some(intent));
    }
    Ok(None)
}

fn is_local_only_root(ctr: &tearleads_client::repos::containers::ContainerRecord) -> bool {
    ctr.parent_id.is_none()
        && ctr.system_slot.as_deref().is_none_or(str::is_empty)
        && ctr.server_created_at.is_none()
        && ctr.metadata_document_id.is_none()
        && ctr.organization_id.is_empty()
}

fn is_remote_root(ctr: &tearleads_client::repos::containers::ContainerRecord) -> bool {
    ctr.parent_id.is_none()
        && ctr.system_slot.as_deref().is_none_or(str::is_empty)
        && ctr.server_created_at.is_some()
        && ctr.metadata_document_id.is_some()
        && !ctr.organization_id.is_empty()
}

fn select_local_container_reconciliation<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    let Some(exec) = runtime.executor.as_ref() else {
        return Ok(None);
    };
    let all = list_all_containers(storage)?;
    let has_local_root = all.iter().any(is_local_only_root);
    let has_local_system = all.iter().any(|c| {
        c.server_created_at.is_none()
            && c.metadata_document_id.is_none()
            && c.system_slot.as_deref().is_some_and(|s| !s.is_empty())
    });
    if !has_local_root && !has_local_system {
        return Ok(None);
    }

    let user_id = &exec.author().signer_user_id;
    let bound_hint = runtime
        .session_root_binding
        .as_ref()
        .filter(|(uid, _, _)| uid == user_id);
    let candidate_remote_root = if let Some((_, org_id, root_id)) = bound_hint {
        all.iter().find(|c| {
            c.id == *root_id
                && c.organization_id == *org_id
                && is_remote_root(c)
                && !runtime
                    .engine
                    .is_organization_sync_blocked(&c.organization_id)
        })
    } else {
        let org_id = &exec.author().organization_id;
        let names_roots = listed_group_names_roots(storage)?;
        let matching: Vec<_> = all
            .iter()
            .filter(|c| {
                !org_id.is_empty()
                    && c.organization_id == *org_id
                    && is_remote_root(c)
                    && !names_roots.contains(&c.id)
                    && !runtime
                        .engine
                        .is_organization_sync_blocked(&c.organization_id)
            })
            .collect();
        match matching[..] {
            [root] => Some(root),
            _ => None,
        }
    };
    let Some(remote_root) = candidate_remote_root else {
        return Ok(None);
    };

    if has_local_root
        && !runtime.rejected_reconcile_targets.contains(&remote_root.id)
        && let Some(local_root) = all
            .iter()
            .find(|c| c.id != remote_root.id && is_local_only_root(c))
    {
        return Ok(Some(ReplayWorkItem::ReconcileLocalRoot {
            local_root_id: local_root.id.clone(),
            remote_root_id: remote_root.id.clone(),
            remote_org_id: remote_root.organization_id.clone(),
        }));
    }

    if has_local_system {
        for remote_sys in &all {
            let Some(slot) = remote_sys.system_slot.as_deref().filter(|s| !s.is_empty()) else {
                continue;
            };
            if remote_sys.server_created_at.is_none()
                || remote_sys.metadata_document_id.is_none()
                || remote_sys.parent_id.as_deref() != Some(remote_root.id.as_str())
                || remote_sys.organization_id != remote_root.organization_id
                || runtime.rejected_reconcile_targets.contains(&remote_sys.id)
            {
                continue;
            }
            if let Some(local_sys) = all.iter().find(|c| {
                tearleads_engine::sync::adopt_decisions::is_foldable_local_system_copy(
                    c,
                    &remote_sys.id,
                    &remote_root.id,
                    &remote_root.organization_id,
                    slot,
                )
            }) {
                return Ok(Some(ReplayWorkItem::ReconcileLocalSystemContainer {
                    local_container_id: local_sys.id.clone(),
                    remote_container_id: remote_sys.id.clone(),
                    remote_root_id: remote_root.id.clone(),
                    remote_org_id: remote_root.organization_id.clone(),
                    system_slot: slot.to_owned(),
                }));
            }
        }
    }
    Ok(None)
}

pub(crate) fn select_next_eligible_intent<H: EngineHostCallbacks>(
    runtime: &WasmSyncRuntime,
    host: &H,
) -> Result<SelectedIntent, SyncError> {
    let engine = &runtime.engine;
    let mut storage = HostStoragePort::new(host);
    let (mut waiting_parent, mut cooldown_retry_at, mut expired_create_retry) = (None, None, None);

    if let Some(reconcile) = select_local_container_reconciliation(runtime, &mut storage)? {
        return Ok(SelectedIntent::Run(Box::new(reconcile)));
    }

    if let Some(intent) = select_create_intent(
        runtime,
        &mut storage,
        host.now_ms(),
        &mut waiting_parent,
        &mut cooldown_retry_at,
        &mut expired_create_retry,
    )? {
        return Ok(SelectedIntent::Run(Box::new(ReplayWorkItem::Intent(
            Box::new(intent),
        ))));
    }
    for intent in list_local_intents_by_lane_status_bounded(
        &mut storage,
        LocalIntentLane::ContainerMove,
        LocalIntentSyncStatus::Pending,
        MAX_INTENT_SCAN,
    )? {
        if let Some(ctr) = get_container(&mut storage, &intent.subject_id)?
            && (engine.is_organization_sync_blocked(&ctr.organization_id)
                || ctr.server_created_at.is_none())
        {
            continue;
        }
        if has_unsynced_container_create_intent(&mut storage, &intent.subject_id)?
            || has_unsynced_container_create_intent(&mut storage, &intent.target_container_id)?
        {
            continue;
        }
        if get_container(&mut storage, &intent.target_container_id)?
            .is_some_and(|dst| dst.server_created_at.is_none())
        {
            continue;
        }
        return Ok(SelectedIntent::Run(Box::new(ReplayWorkItem::Intent(
            Box::new(intent),
        ))));
    }
    for intent in list_local_intents_by_lane_status_bounded(
        &mut storage,
        LocalIntentLane::DocumentPlacement,
        LocalIntentSyncStatus::Pending,
        MAX_INTENT_SCAN,
    )? {
        if let Some(dst) = get_container(&mut storage, &intent.target_container_id)?
            && (engine.is_organization_sync_blocked(&dst.organization_id)
                || dst.server_created_at.is_none())
        {
            continue;
        }
        if has_unsynced_container_create_intent(&mut storage, &intent.target_container_id)? {
            continue;
        }
        let targets = list_intent_link_targets(&mut storage, std::slice::from_ref(&intent.id))?
            .remove(&intent.id)
            .unwrap_or_default();
        let mut blocked_local = false;
        for t in &targets {
            if matches!(
                t.operation,
                IntentLinkOperation::Link | IntentLinkOperation::Keep
            ) && (get_container(&mut storage, &t.container_id)?
                .is_some_and(|c| c.server_created_at.is_none())
                || has_unsynced_container_create_intent(&mut storage, &t.container_id)?)
            {
                blocked_local = true;
                break;
            }
        }
        if !blocked_local {
            return Ok(SelectedIntent::Run(Box::new(ReplayWorkItem::Intent(
                Box::new(intent),
            ))));
        }
    }
    if let Some(work) = select_local_document_create(engine, &mut storage)? {
        return Ok(SelectedIntent::Run(Box::new(work)));
    }
    if let Some(retry_intent) = expired_create_retry {
        return Ok(SelectedIntent::Run(Box::new(ReplayWorkItem::Intent(
            Box::new(retry_intent),
        ))));
    }
    if let Some(parent_id) = waiting_parent {
        return Ok(SelectedIntent::WaitParentListing {
            parent_id,
            cooldown_retry_at,
        });
    }
    if let Some(retry_at_ms) = cooldown_retry_at {
        return Ok(SelectedIntent::RetryCooldown { retry_at_ms });
    }
    Ok(SelectedIntent::None)
}

pub(crate) fn select_local_document_create<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    let app_kind = &engine.config().app_kind;
    let res = storage.exec(&SqlQuery {
        sql: concat!(
            r#"SELECT d.local_id, COALESCE(NULLIF(p.container_id, ''), ("#,
            r#"SELECT l.container_id FROM "document_container_projection" l "#,
            r#"WHERE l.document_id = d.local_id ORDER BY l.updated_at ASC, l.container_id ASC LIMIT 1"#,
            r#")) AS container_id FROM "documents" d "#,
            r#"LEFT JOIN "document_projection" p ON p.local_id = d.local_id "#,
            r#"WHERE d.app_kind = ?1 AND d.document_id IS NULL "#,
            r#"AND d.sync_failure_code IS NULL AND d.sync_failure_message IS NULL "#,
            r#"AND (EXISTS (SELECT 1 FROM "document_history_updates" u "#,
            r#"WHERE u.app_kind = d.app_kind AND u.local_id = d.local_id AND u.update_id IS NOT NULL) "#,
            r#"OR NOT EXISTS (SELECT 1 FROM "document_history_updates" u "#,
            r#"WHERE u.app_kind = d.app_kind AND u.local_id = d.local_id)) "#,
            r#"ORDER BY d.updated_at ASC, d.local_id ASC LIMIT 256"#,
        )
        .to_owned(),
        bindings: vec![SqlValue::Text(app_kind.clone())],
    })?;
    for row in &res.rows {
        let Some(SqlValue::Text(local_id)) = row.columns.get("local_id") else {
            continue;
        };
        let Some(SqlValue::Text(container_id)) = row.columns.get("container_id") else {
            continue;
        };
        if container_id.is_empty() {
            continue;
        }
        let Some(ctr) = get_container(storage, container_id)? else {
            continue;
        };
        if ctr.server_created_at.is_none()
            || engine.is_organization_sync_blocked(&ctr.organization_id)
            || has_unsynced_container_create_intent(storage, container_id)?
        {
            continue;
        }
        let frozen_seed =
            tearleads_engine::sync::document_push::snapshot_initial_seed_for_local_doc(
                storage, app_kind, local_id,
            )?;
        return Ok(Some(ReplayWorkItem::CreateLocalDocument {
            local_id: local_id.clone(),
            container_id: container_id.clone(),
            frozen_seed,
        }));
    }
    Ok(None)
}

pub(crate) fn snapshot_placement_doc_projection<S: StoragePort + ?Sized>(
    exec: Option<&mut DefaultSyncLaneExecutor>,
    storage: &mut S,
    work: &ReplayWorkItem,
) -> Option<(String, Option<Value>)> {
    let ReplayWorkItem::Intent(intent) = work else {
        return None;
    };
    if intent.lane != LocalIntentLane::DocumentPlacement {
        return None;
    }
    let proj = exec.and_then(|e| e.snapshot_fresh_doc_projection(storage, &intent.subject_id));
    Some((intent.subject_id.clone(), proj))
}

pub(crate) fn apply_placement_doc_projection_snapshot(
    exec: &mut DefaultSyncLaneExecutor,
    snapshot: Option<&(String, Option<Value>)>,
    initial_cache_eviction_epoch: u64,
) {
    if let Some((doc_id, proj)) = snapshot {
        match proj {
            Some(value) => {
                exec.restore_verified_doc_projection_snapshot(doc_id.clone(), value.clone());
            }
            None => exec.remove_verified_doc_projection(doc_id),
        }
        exec.set_replay_eviction_since(Some(initial_cache_eviction_epoch));
    }
}

pub(crate) fn record_create_target_if_posting_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    work: &ReplayWorkItem,
    req: &HttpRequest,
) -> Result<(), tearleads_client::repos::RepoError> {
    if let ReplayWorkItem::CreateLocalDocument {
        local_id,
        container_id,
        ..
    } = work
        && matches!(req.method, HttpMethod::Post)
        && req
            .url
            .split(['?', '#'])
            .next()
            .is_some_and(|p| p.ends_with("/documents"))
    {
        return record_document_create_target(storage, app_kind, local_id, container_id);
    }
    Ok(())
}

pub(crate) fn record_intent_keying_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    work: &ReplayWorkItem,
    err: &SyncError,
    now_iso: &str,
) {
    let (operation, obj_kind, obj_id) = match work {
        ReplayWorkItem::CreateLocalDocument { local_id, .. } => {
            ("document.sync", "document", Some(local_id.as_str()))
        }
        _ => ("container.destination.verify", "container", None),
    };
    tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident(
        storage,
        Some(api_origin),
        operation,
        obj_kind,
        obj_id,
        None,
        err,
        now_iso,
    );
}
