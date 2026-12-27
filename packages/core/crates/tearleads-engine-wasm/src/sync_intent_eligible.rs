//! Eligibility selector for local container reconciliation and pending local
//! outbox intents (`sync_intent_lanes`).

use serde_json::Value;
use tearleads_client::backup::table::parse_iso_timestamp_ms;
use tearleads_client::ports::{HttpMethod, HttpRequest, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, get_container_tombstone,
};
use tearleads_client::repos::document_runtime::list_intent_link_targets;
use tearleads_client::repos::documents::record_document_create_target;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_client::repos::typed_places::has_held_place;
use tearleads_client::repos::waiting_moves::{
    container_takes_nothing_yet, container_waits_for_move,
};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync_intent_documents::select_local_document_create;
use crate::sync_intent_reconcile::waits_for_listed_role;
use crate::sync_intent_roots::{ReplayWorkItem, select_listed_root, select_root_work};
use crate::sync_intent_select::MAX_INTENT_SCAN;
use crate::sync_refused_moves::RefusedBefore;
use crate::sync_runtime::WasmSyncRuntime;

#[path = "sync_move_order.rs"]
mod move_order;

pub(crate) use move_order::name_leavers;
use move_order::select_move_intent;

pub(crate) enum SelectedIntent {
    Run(Box<ReplayWorkItem>),
    /// Nothing is left that has not failed yet. The folder whose listing something waits
    /// for is read as well, or a change that always fails would keep that waiting.
    RunAgain {
        work: Box<ReplayWorkItem>,
        parent_id: Option<String>,
    },
    WaitParentListing {
        parent_id: String,
        cooldown_retry_at: Option<u64>,
    },
    RetryCooldown {
        retry_at_ms: u64,
    },
    None,
}

impl SelectedIntent {
    fn run(intent: LocalIntentRecord) -> Self {
        Self::Run(Box::new(ReplayWorkItem::Intent(Box::new(intent))))
    }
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

/// Whether only the user can end what the creation waits for.
fn is_creation_held(intent: &LocalIntentRecord) -> bool {
    matches!(&intent.hold, LocalIntentHold::Held { kind, .. }
        if kind == "slot_taken" || kind == "path_too_deep")
}

/// For a folder that is still to be created: whether it will be without the user doing
/// anything.
fn will_be_created<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<bool>, SyncError> {
    let creation = get_local_intent(storage, LocalIntentLane::ContainerCreate, container_id)?;
    let Some(intent) =
        creation.filter(|intent| !matches!(intent.sync_status, LocalIntentSyncStatus::Synced))
    else {
        return Ok(None);
    };
    Ok(Some(
        matches!(intent.sync_status, LocalIntentSyncStatus::Pending)
            && !is_creation_held(&intent)
            && !has_held_place(storage, CONTAINER_METADATA_APP_KIND, container_id, "")?,
    ))
}

fn select_create_intent<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    waiting_parent: &mut Option<String>,
    later: &mut RefusedBefore,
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
            _ if is_creation_held(&intent) => continue,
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
            && (has_held_place(storage, CONTAINER_METADATA_APP_KIND, &intent.subject_id, "")?
                || get_container(storage, &intent.target_container_id)?
                    .is_some_and(|p| p.server_created_at.is_none())
                || container_takes_nothing_yet(storage, &intent.target_container_id)?)
        {
            continue;
        }
        let next = runtime.unless_refused_before(intent, later);
        if next.is_some() {
            return Ok(next);
        }
    }
    Ok(None)
}

fn run(work: ReplayWorkItem) -> SelectedIntent {
    SelectedIntent::Run(Box::new(work))
}

fn select_placement_intent<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    later: &mut RefusedBefore,
) -> Result<Option<LocalIntentRecord>, SyncError> {
    let engine = &runtime.engine;
    for intent in list_local_intents_by_lane_status_bounded(
        storage,
        LocalIntentLane::DocumentPlacement,
        LocalIntentSyncStatus::Pending,
        MAX_INTENT_SCAN,
    )? {
        if let Some(dst) = get_container(storage, &intent.target_container_id)?
            && engine.is_organization_sync_blocked(&dst.organization_id)
        {
            continue;
        }
        if is_placement_intent_blocked(storage, &engine.config().app_kind, &intent)? {
            continue;
        }
        if let Some(intent) = runtime.unless_refused_before(intent, later) {
            return Ok(Some(intent));
        }
    }
    Ok(None)
}

/// Whether a note cannot be put into the folder yet.
fn takes_no_note_yet<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder: &str,
) -> Result<bool, SyncError> {
    Ok(container_takes_nothing_yet(storage, folder)?
        || get_container(storage, folder)?.is_some_and(|c| c.server_created_at.is_none()))
}

fn is_placement_intent_blocked<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    intent: &LocalIntentRecord,
) -> Result<bool, SyncError> {
    if tearleads_engine::editing::is_cancelled(intent) {
        return Ok(false);
    }
    if has_held_place(
        storage,
        app_kind,
        intent.local_id.as_deref().unwrap_or(""),
        &intent.subject_id,
    )? || get_container(storage, &intent.target_container_id)?
        .is_some_and(|dst| dst.server_created_at.is_none())
        || has_unsynced_container_create_intent(storage, &intent.target_container_id)?
    {
        return Ok(true);
    }
    let targets = list_intent_link_targets(storage, std::slice::from_ref(&intent.id))?
        .remove(&intent.id)
        .unwrap_or_default();
    // Without a list, the entry moves the note into the folder that it names.
    if targets.is_empty() && container_waits_for_move(storage, &intent.target_container_id)? {
        return Ok(true);
    }
    for t in &targets {
        // `Keep` can be a taken-back `Unlink` that may still re-link into the folder.
        if t.operation.is_wanted() && takes_no_note_yet(storage, &t.container_id)? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn select_next_eligible_intent<H: EngineHostCallbacks>(
    runtime: &WasmSyncRuntime,
    host: &H,
) -> Result<SelectedIntent, SyncError> {
    let engine = &runtime.engine;
    let mut storage = HostStoragePort::new(host);
    let mut waiting_parent = None;
    let mut later = RefusedBefore::at(host.now_ms());

    if let Some(root_work) = select_root_work(runtime, &mut storage)? {
        return Ok(run(root_work));
    }
    if let Some(intent) =
        select_create_intent(runtime, &mut storage, &mut waiting_parent, &mut later)?
    {
        return Ok(SelectedIntent::run(intent));
    }
    if let Some(intent) = select_move_intent(runtime, &mut storage, &mut later)? {
        return Ok(SelectedIntent::run(intent));
    }
    if let Some(intent) = select_placement_intent(runtime, &mut storage, &mut later)? {
        return Ok(SelectedIntent::run(intent));
    }
    if let Some(work) =
        select_local_document_create(engine, &mut storage, &runtime.failed_tries, &mut later)?
    {
        return Ok(run(work));
    }
    if let Some(intent) = later.due_again {
        return Ok(SelectedIntent::run(intent));
    }
    let now_ms = host.now_ms();
    if let Some(root_work) =
        select_listed_root(runtime, &mut storage, now_ms, &mut later.next_retry_at)?
    {
        return Ok(run(root_work));
    }
    if let Some((_, work)) = later.failed_first {
        return Ok(SelectedIntent::RunAgain {
            work: Box::new(work),
            parent_id: waiting_parent,
        });
    }
    if let Some(parent_id) = waiting_parent {
        return Ok(SelectedIntent::WaitParentListing {
            parent_id,
            cooldown_retry_at: later.next_retry_at,
        });
    }
    if let Some(retry_at_ms) = later.next_retry_at {
        return Ok(SelectedIntent::RetryCooldown { retry_at_ms });
    }
    Ok(SelectedIntent::None)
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

fn parse_link_set_document_id(url: &str) -> Option<&str> {
    let path = url.split(['?', '#']).next()?;
    let trimmed = path
        .strip_suffix("/link")
        .or_else(|| path.strip_suffix("/unlink"))?;
    let (prefix, doc_id) = trimmed.rsplit_once('/')?;
    if !prefix.ends_with("/documents") || doc_id.is_empty() {
        return None;
    }
    Some(doc_id)
}

/// Durably persists a pending self-authored content-key marker outside any
/// rolled-back `run_in_remote_savepoint` before an HTTP `POST /documents/{id}/link`
/// or `/unlink` with a newly signed rotating bundle leaves the device.
pub(crate) fn record_link_set_pending_pin_if_posting_request<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    app_kind: &str,
    req: &HttpRequest,
    now_iso: &str,
) -> Result<(), SyncError> {
    if !matches!(req.method, HttpMethod::Post) || req.body.is_empty() {
        return Ok(());
    }
    let Some(document_id) = parse_link_set_document_id(&req.url) else {
        return Ok(());
    };
    let Ok(body) = serde_json::from_slice::<Value>(&req.body) else {
        return Ok(());
    };
    let Some(bundle) = body
        .get("contentKeyBundle")
        .filter(|b| b.get("signedBundle").is_some())
    else {
        return Ok(());
    };
    tearleads_engine::sync::step_projection_checkpoints::record_link_set_pending_pin_for_document(
        storage,
        api_origin,
        app_kind,
        document_id,
        bundle,
        now_iso,
    )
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

pub(crate) fn record_pre_post_intent_markers<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    app_kind: &str,
    work: &ReplayWorkItem,
    req: &HttpRequest,
    now_iso: &str,
) -> Result<(), SyncError> {
    record_create_target_if_posting_document(storage, app_kind, work, req)?;
    record_link_set_pending_pin_if_posting_request(storage, api_origin, app_kind, req, now_iso)
}

/// Persists keying incidents after a rolled-back `run_in_remote_savepoint`.
/// Because savepoint rollback discards any incident written inside `tx`,
/// [`SyncError::ContentKeyEpochPinConflict`] always writes its rich
/// `document.content_key_epoch` row here instead of a generic operation.
pub(crate) fn record_rolled_back_keying_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    operation: &str,
    object_kind: &str,
    object_id: Option<&str>,
    err: &SyncError,
    now_iso: &str,
) {
    if let SyncError::ContentKeyEpochPinConflict(conflict) = err {
        let _ = tearleads_engine::sync::step_projection_checkpoints::record_content_key_epoch_pin_conflict_incident(
            storage,
            Some(api_origin),
            conflict,
            now_iso,
        );
        return;
    }
    tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident(
        storage,
        Some(api_origin),
        operation,
        object_kind,
        object_id,
        None,
        err,
        now_iso,
    );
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
    record_rolled_back_keying_incident(
        storage, api_origin, operation, obj_kind, obj_id, err, now_iso,
    );
}

#[cfg(test)]
#[path = "sync_intent_pin_tests.rs"]
mod pin_tests;
