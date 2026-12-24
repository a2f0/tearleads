//! Eligibility selector for local container reconciliation and pending local
//! outbox intents (`sync_intent_lanes`).

use serde_json::Value;
use tearleads_client::backup::table::parse_iso_timestamp_ms;
use tearleads_client::ports::{HttpMethod, HttpRequest, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, get_container_tombstone,
};
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::documents::record_document_create_target;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_client::repos::typed_places::has_held_place;
use tearleads_client::repos::waiting_moves::{
    container_takes_nothing_yet, container_waits_for_move, folder_and_above,
    folder_and_above_on_server, move_waits_for_target,
};
use tearleads_core::canonical::StringSet;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync_intent_documents::select_local_document_create;
use crate::sync_intent_reconcile::waits_for_listed_role;
use crate::sync_intent_roots::{ReplayWorkItem, select_listed_root, select_root_work};
use crate::sync_intent_select::MAX_INTENT_SCAN;
use crate::sync_refused_moves::RefusedBefore;
use crate::sync_runtime::WasmSyncRuntime;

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

/// Folders whose creation or move cannot go through until a change does that has failed.
///
/// Somebody can take a folder out of another one and then move that one to where more people
/// read. Sent the other way round, these people would get both. The order of the moves
/// prevents it, but a change that failed lets others go first. So a folder is kept back
/// while something that left it before is stuck.
///
/// What waits for another reason keeps nothing back. Two folders that exchange what is in
/// them, and are then both moved, would wait for each other for good.
#[derive(Default)]
struct StuckFolders {
    ids: StringSet,
    /// What the server may still have the moved ones among them in.
    left: StringSet,
    /// Moves that wait, with their target.
    waiting: Vec<(String, String)>,
    /// The same, with all that the target lies in.
    waiting_for: Vec<(String, StringSet)>,
}

impl StuckFolders {
    fn add_moved<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        folder: String,
    ) -> Result<(), SyncError> {
        self.left
            .extend(folder_and_above_on_server(storage, &folder)?);
        let _ = self.ids.insert(folder);
        Ok(())
    }

    fn take_one_that_waits_for_them(&mut self) -> Option<String> {
        let mut waiting = self.waiting_for.iter();
        let at = waiting.position(|(_, above)| above.iter().any(|id| self.ids.contains(id)))?;
        Some(self.waiting_for.swap_remove(at).0)
    }

    /// Whether something that is stuck has to leave `folder` before that is moved.
    fn keep_back<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        folder: &str,
    ) -> Result<bool, SyncError> {
        if self.ids.is_empty() {
            return Ok(false);
        }
        for (moved, target) in self.waiting.drain(..) {
            let above = folder_and_above(storage, &target)?;
            self.waiting_for.push((moved, above));
        }
        while let Some(moved) = self.take_one_that_waits_for_them() {
            self.add_moved(storage, moved)?;
        }
        Ok(self.left.contains(folder))
    }
}

/// The moves that can go out, and those that wait for the creation of their new folder, in
/// the order in which they were made.
fn list_moves<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<LocalIntentRecord>, SyncError> {
    let mut list = |status| {
        let lane = LocalIntentLane::ContainerMove;
        list_local_intents_by_lane_status_bounded(storage, lane, status, MAX_INTENT_SCAN)
    };
    let mut moves = list(LocalIntentSyncStatus::Pending)?;
    if !moves.is_empty() {
        let blocked = list(LocalIntentSyncStatus::Blocked)?;
        // One with a reason was refused.
        moves.extend(blocked.into_iter().filter(|i| i.failure_code.is_none()));
        moves.sort_by(|a, b| (&a.created_at, &a.id).cmp(&(&b.created_at, &b.id)));
    }
    Ok(moves)
}

fn select_move_intent<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    later: &mut RefusedBefore,
) -> Result<Option<LocalIntentRecord>, SyncError> {
    let mut stuck = StuckFolders {
        ids: later.failed_subjects.clone(),
        ..StuckFolders::default()
    };
    for intent in list_moves(storage)? {
        let folder = intent.subject_id.clone();
        if matches!(intent.sync_status, LocalIntentSyncStatus::Blocked)
            || is_move_intent_blocked(&runtime.engine, storage, &intent)?
        {
            stuck.waiting.push((folder, intent.target_container_id));
            continue;
        }
        if !stuck.keep_back(storage, &folder)? {
            if let Some(intent) = runtime.unless_refused_before(intent, later) {
                return Ok(Some(intent));
            }
            if !later.failed_subjects.contains(&folder) {
                continue;
            }
        }
        stuck.add_moved(storage, folder)?;
    }
    Ok(None)
}

fn is_move_intent_blocked<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    intent: &LocalIntentRecord,
) -> Result<bool, SyncError> {
    if engine.is_container_org_blocked(storage, &intent.subject_id)?
        || get_container(storage, &intent.subject_id)?
            .is_some_and(|ctr| ctr.server_created_at.is_none())
        || get_container(storage, &intent.target_container_id)?
            .is_some_and(|dst| engine.is_organization_sync_blocked(&dst.organization_id))
        || has_unsynced_container_create_intent(storage, &intent.subject_id)?
    {
        return Ok(true);
    }
    Ok(!tearleads_engine::editing::is_cancelled(intent)
        && (has_held_place(storage, CONTAINER_METADATA_APP_KIND, &intent.subject_id, "")?
            || move_waits_for_target(storage, &intent.subject_id, &intent.target_container_id)?
            || get_container(storage, &intent.target_container_id)?
                .is_some_and(|dst| dst.server_created_at.is_none())))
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
        let folder = &t.container_id;
        let waits = match t.operation {
            IntentLinkOperation::Link | IntentLinkOperation::Keep => {
                container_takes_nothing_yet(storage, folder)?
            }
            IntentLinkOperation::Unlink | IntentLinkOperation::Undo => continue,
        };
        if waits || get_container(storage, folder)?.is_some_and(|c| c.server_created_at.is_none()) {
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
