//! Finished pending-write queue assembly (`ListPendingWrites`).

use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
};
use tearleads_client::sync::attention::{SyncAttentionCategory, SyncRefusalCode};
use tearleads_core::canonical::StringMap;
use tearleads_engine::editing::{CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND};
use tearleads_proto::engine::v1::{
    ListPendingWritesRequest, ListPendingWritesResponse, PendingHeldPlace, PendingLeaver,
    PendingWriteItem, PendingWriteObjectKind, PendingWriteOperation, PendingWriteOperationKind,
    PendingWriteStatus,
};

use crate::containers::commands_held_places::HeldPlaceRow;
use crate::containers::proto_containers_recovery::usize_to_u64;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::proto_dispatch::{EngineProtoError, validate_opt_limit};
use crate::queries::commands_pending_writes::{
    PendingAttachmentRow, PendingWritesCoreResult, QueuedUpdateRow, list_pending_writes_core,
};
use crate::session_state::WasmEngineState;
use crate::sync::intents::sync_failed_tries::FailedTry;
use crate::sync::intents::sync_intent_eligible::name_leavers;

#[path = "commands_document_sync_state.rs"]
pub(crate) mod doc_state;
pub(crate) use doc_state::{leading_refusal, leading_refusal_code, load_document_sync_state_proto};

fn object_kind_from_app_kind(app_kind: &str) -> PendingWriteObjectKind {
    if app_kind == CONTAINER_METADATA_APP_KIND {
        PendingWriteObjectKind::Container
    } else if app_kind == DOCUMENTS_APP_KIND {
        PendingWriteObjectKind::Document
    } else {
        PendingWriteObjectKind::Unknown
    }
}

pub(crate) fn intent_operation_kind(intent_type: &str) -> PendingWriteOperationKind {
    if intent_type.contains("move") {
        PendingWriteOperationKind::Move
    } else if intent_type.contains("create") {
        PendingWriteOperationKind::Create
    } else if intent_type.contains("revalidat") {
        PendingWriteOperationKind::Revalidation
    } else {
        PendingWriteOperationKind::Update
    }
}

/// The folder that has the item once its move is cancelled, or `None` if that is
/// not certain. The engine shows a refused document in its folder again
/// (`shown_in`), and keeps the first parent of a moved folder.
pub(crate) fn return_container_id_of_move(
    intent: &LocalIntentRecord,
    shown_in: Option<&str>,
) -> Option<String> {
    if matches!(&intent.hold, LocalIntentHold::Held { kind, .. } if kind == "placement_reconciled")
    {
        return shown_in.map(str::to_owned);
    }
    if intent.lane == LocalIntentLane::DocumentPlacement {
        None
    } else {
        intent.source_container_id.clone()
    }
}

fn last_try_fields(
    refused_at: Option<String>,
    last_try: Option<&FailedTry>,
) -> (Option<String>, Option<String>) {
    match last_try {
        Some(failed) => (
            Some(format_epoch_ms_iso(failed.failed_at_ms)),
            Some(failed.message.clone()),
        ),
        None => (refused_at, None),
    }
}

#[derive(Default)]
struct ItemEntry {
    object_kind: PendingWriteObjectKind,
    local_id: String,
    remote_id: Option<String>,
    container_id: Option<String>,
    organization_id: Option<String>,
    name: Option<String>,
    namespace: Option<String>,
    status: PendingWriteStatus,
    primary_refusal_code: Option<SyncRefusalCode>,
    created_at: Option<String>,
    updated_at: Option<String>,
    held_place: Option<PendingHeldPlace>,
    operations: Vec<PendingWriteOperation>,
}

impl ItemEntry {
    fn new(object_kind: PendingWriteObjectKind, local_id: String) -> Self {
        Self {
            object_kind,
            local_id,
            status: PendingWriteStatus::Pending,
            ..Self::default()
        }
    }
}

#[derive(Default)]
struct PendingWriteQueueBuilder {
    items: Vec<ItemEntry>,
    indexes: [StringMap<usize>; 3],
}

impl PendingWriteQueueBuilder {
    const fn kind_slot(kind: PendingWriteObjectKind) -> usize {
        match kind {
            PendingWriteObjectKind::Document => 0,
            PendingWriteObjectKind::Container => 1,
            PendingWriteObjectKind::Unknown | PendingWriteObjectKind::Unspecified => 2,
        }
    }

    fn with_entry(
        &mut self,
        init: ItemEntry,
        organization_id: Option<String>,
        updated_at: Option<String>,
        apply: impl FnOnce(&mut ItemEntry),
    ) {
        let slot = Self::kind_slot(init.object_kind);
        let entry = if let Some(&idx) = self.indexes.get(slot).and_then(|m| m.get(&init.local_id)) {
            self.items.get_mut(idx)
        } else {
            let idx = self.items.len();
            let key = init.local_id.clone();
            self.items.push(init);
            if let Some(map) = self.indexes.get_mut(slot) {
                let _ = map.insert(key, idx);
            }
            self.items.last_mut()
        };
        if let Some(entry) = entry {
            if entry.organization_id.is_none() {
                entry.organization_id = organization_id;
            }
            if entry.updated_at.is_none() {
                entry.updated_at = updated_at;
            }
            apply(entry);
        }
    }

    fn container_id_of(
        &self,
        object_kind: PendingWriteObjectKind,
        local_id: &str,
    ) -> Option<String> {
        let &idx = self
            .indexes
            .get(Self::kind_slot(object_kind))
            .and_then(|m| m.get(local_id))?;
        self.items.get(idx)?.container_id.clone()
    }

    fn finish(self) -> Vec<PendingWriteItem> {
        self.items
            .into_iter()
            .map(|entry| {
                let category = entry
                    .primary_refusal_code
                    .map(|code| code.category().as_str().to_owned());
                PendingWriteItem {
                    object_kind: entry.object_kind.into(),
                    local_id: entry.local_id,
                    remote_id: entry.remote_id,
                    container_id: entry.container_id,
                    organization_id: entry.organization_id,
                    name: entry.name,
                    namespace: entry.namespace,
                    status: entry.status.into(),
                    primary_refusal_code: entry
                        .primary_refusal_code
                        .map(|code| code.as_str().to_owned()),
                    category,
                    created_at: entry.created_at,
                    updated_at: entry.updated_at,
                    held_place: entry.held_place,
                    operations: entry.operations,
                }
            })
            .collect()
    }
}

fn status_proto(blocked: bool) -> i32 {
    if blocked {
        PendingWriteStatus::Blocked.into()
    } else {
        PendingWriteStatus::Pending.into()
    }
}

fn mark_entry_blocked(entry: &mut ItemEntry, refusal_code: Option<SyncRefusalCode>) {
    entry.status = PendingWriteStatus::Blocked;
    entry.primary_refusal_code = leading_refusal_code([entry.primary_refusal_code, refusal_code]);
}

fn add_queued_update(builder: &mut PendingWriteQueueBuilder, u: QueuedUpdateRow) {
    let object_kind = object_kind_from_app_kind(&u.app_kind);
    let namespace = (object_kind == PendingWriteObjectKind::Unknown).then_some(u.app_kind);
    let is_unsynced_doc =
        object_kind == PendingWriteObjectKind::Document && u.document_id.is_none();
    let refusal_code = u
        .sync_failure_code
        .as_deref()
        .and_then(SyncRefusalCode::parse);
    let category = refusal_code.map(SyncRefusalCode::category);
    let init = ItemEntry {
        remote_id: u.document_id,
        container_id: u.container_id.clone(),
        name: u.title,
        namespace,
        created_at: u.oldest_created_at.clone(),
        ..ItemEntry::new(object_kind, u.local_id)
    };
    builder.with_entry(
        init,
        u.organization_id,
        u.newest_created_at.clone(),
        |entry| {
            let op_status = if refusal_code == Some(SyncRefusalCode::FolderPlaceChanged) {
                mark_entry_blocked(entry, refusal_code);
                PendingWriteStatus::Blocked
            } else {
                if entry.primary_refusal_code.is_none() {
                    entry.primary_refusal_code = refusal_code;
                }
                let has_error = (u.sync_failure_message.is_some() || refusal_code.is_some())
                    && category != Some(SyncAttentionCategory::Waiting);
                if has_error && entry.status != PendingWriteStatus::Blocked {
                    entry.status = PendingWriteStatus::Error;
                }
                PendingWriteStatus::Pending
            };
            let (last_attempted_at, last_try_error) =
                last_try_fields(u.sync_failure_attempted_at, u.last_try.as_ref());
            let op = PendingWriteOperation {
                kind: PendingWriteOperationKind::Update.into(),
                status: op_status.into(),
                count: u.update_count,
                category: category.map(|c| c.as_str().to_owned()),
                refusal_code: refusal_code.map(|c| c.as_str().to_owned()),
                last_error: u.sync_failure_message,
                last_try_error,
                last_attempted_at,
                target_container_id: u.container_id,
                created_at: u.oldest_created_at,
                updated_at: u.newest_created_at,
                ..PendingWriteOperation::default()
            };
            if is_unsynced_doc
                && !entry
                    .operations
                    .iter()
                    .any(|existing| existing.kind() == PendingWriteOperationKind::Create)
            {
                let mut create_op = op.clone();
                create_op.kind = PendingWriteOperationKind::Create.into();
                create_op.count = 1;
                entry.operations.insert(0, create_op);
            }
            entry.operations.push(op);
        },
    );
}

fn add_attachment(builder: &mut PendingWriteQueueBuilder, att: PendingAttachmentRow) {
    let refusal_code = att
        .sync_failure_code
        .as_deref()
        .and_then(SyncRefusalCode::parse);
    let is_held_by_place = refusal_code == Some(SyncRefusalCode::FolderPlaceChanged);
    let init = ItemEntry {
        remote_id: att.document_id,
        container_id: att.container_id.clone(),
        name: att.title.or(Some(att.name)),
        created_at: Some(att.created_at.clone()),
        ..ItemEntry::new(PendingWriteObjectKind::Document, att.local_id)
    };
    builder.with_entry(init, att.organization_id, None, |entry| {
        if is_held_by_place {
            mark_entry_blocked(entry, refusal_code);
        } else if entry.primary_refusal_code.is_none() {
            entry.primary_refusal_code = refusal_code;
        }
        let (last_attempted_at, last_try_error) = last_try_fields(None, att.last_try.as_ref());
        entry.operations.push(PendingWriteOperation {
            kind: PendingWriteOperationKind::Attachment.into(),
            status: status_proto(is_held_by_place),
            count: 1,
            byte_length: att.byte_length,
            category: refusal_code.map(|c| c.category().as_str().to_owned()),
            refusal_code: refusal_code.map(|c| c.as_str().to_owned()),
            last_try_error,
            last_attempted_at,
            target_container_id: att.container_id,
            created_at: Some(att.created_at),
            ..PendingWriteOperation::default()
        });
    });
}

fn add_local_intent(
    builder: &mut PendingWriteQueueBuilder,
    intent: LocalIntentRecord,
    organization_id: Option<String>,
    last_try: Option<&FailedTry>,
    leaver: Option<PendingLeaver>,
) {
    if intent.sync_status == LocalIntentSyncStatus::Synced {
        return;
    }
    let object_kind = if matches!(
        intent.lane,
        LocalIntentLane::ContainerMove | LocalIntentLane::ContainerCreate
    ) || intent.intent_type.starts_with("container")
    {
        PendingWriteObjectKind::Container
    } else {
        PendingWriteObjectKind::Document
    };
    let local_id = intent
        .local_id
        .clone()
        .unwrap_or_else(|| intent.subject_id.clone());
    // Only text or a file that waits names the folder that a note is shown in.
    let shown_in = builder.container_id_of(object_kind, &local_id);
    let kind = intent_operation_kind(&intent.intent_type);
    let refusal_code = intent
        .failure_code
        .as_deref()
        .and_then(SyncRefusalCode::parse);
    // `folder_move_refused` names another entry's refusal; this entry only waits for it.
    let is_blocked = intent.sync_status == LocalIntentSyncStatus::Blocked
        || (intent.failure_code.is_some()
            && refusal_code != Some(SyncRefusalCode::FolderMoveRefused));
    let (move_leaver, return_container_id) = if kind == PendingWriteOperationKind::Move {
        (
            leaver,
            return_container_id_of_move(&intent, shown_in.as_deref()),
        )
    } else {
        (None, None)
    };
    let init = ItemEntry {
        remote_id: Some(intent.subject_id),
        container_id: Some(intent.target_container_id.clone()),
        created_at: Some(intent.created_at.clone()),
        ..ItemEntry::new(object_kind, local_id)
    };
    let updated_at = intent.updated_at.clone();
    builder.with_entry(init, organization_id, Some(updated_at), |entry| {
        if is_blocked {
            mark_entry_blocked(entry, refusal_code);
        } else if entry.primary_refusal_code.is_none() {
            entry.primary_refusal_code = refusal_code;
        }
        let (last_attempted_at, last_try_error) =
            last_try_fields(intent.last_attempted_at, last_try);
        entry.operations.push(PendingWriteOperation {
            kind: kind.into(),
            status: status_proto(is_blocked),
            count: 1,
            refusal_code: refusal_code.map(|c| c.as_str().to_owned()),
            last_error: intent.last_error,
            last_try_error,
            last_attempted_at,
            target_container_id: Some(intent.target_container_id),
            created_at: Some(intent.created_at),
            updated_at: Some(intent.updated_at),
            leaver: move_leaver,
            return_container_id,
            ..PendingWriteOperation::default()
        });
    });
}

fn add_held_place(builder: &mut PendingWriteQueueBuilder, held: HeldPlaceRow) {
    let object_kind = object_kind_from_app_kind(&held.app_kind);
    let existed = builder
        .indexes
        .get(PendingWriteQueueBuilder::kind_slot(object_kind))
        .is_some_and(|m| m.contains_key(&held.local_id));
    let init = ItemEntry {
        container_id: held.container_ids.last().cloned(),
        namespace: (object_kind == PendingWriteObjectKind::Unknown).then(|| held.app_kind.clone()),
        ..ItemEntry::new(object_kind, held.local_id.clone())
    };
    let proto = held.into_proto();
    builder.with_entry(init, None, None, |entry| {
        entry.held_place = Some(proto);
        mark_entry_blocked(entry, Some(SyncRefusalCode::FolderPlaceChanged));
        if !existed {
            entry.operations.push(PendingWriteOperation {
                kind: PendingWriteOperationKind::Create.into(),
                status: PendingWriteStatus::Blocked.into(),
                count: 1,
                category: Some(
                    SyncRefusalCode::FolderPlaceChanged
                        .category()
                        .as_str()
                        .to_owned(),
                ),
                refusal_code: Some(SyncRefusalCode::FolderPlaceChanged.as_str().to_owned()),
                target_container_id: entry.container_id.clone(),
                ..PendingWriteOperation::default()
            });
        }
    });
}

/// Groups raw pending-write rows into finished queue items ready for display.
pub(crate) fn build_pending_write_items(res: PendingWritesCoreResult) -> Vec<PendingWriteItem> {
    let mut builder = PendingWriteQueueBuilder::default();
    for u in res.queued_updates {
        add_queued_update(&mut builder, u);
    }
    for a in res.pending_attachments {
        add_attachment(&mut builder, a);
    }
    let mut org_ids = res.intent_organization_ids;
    let mut leavers = res.intent_leavers;
    for intent in res.local_intents {
        let org_id = org_ids.remove(&intent.id);
        let leaver = leavers.remove(&intent.id);
        let last_try = res.intent_last_tries.get(&intent.id);
        add_local_intent(&mut builder, intent, org_id, last_try, leaver);
    }
    for held in res.held_places {
        add_held_place(&mut builder, held);
    }
    builder.finish()
}

pub(crate) fn list_pending_writes_proto<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    request: ListPendingWritesRequest,
) -> Result<ListPendingWritesResponse, EngineProtoError> {
    let limit = validate_opt_limit(request.limit, "limit", 500, 2000)?;
    let mut res = list_pending_writes_core(host, limit).map_err(EngineProtoError::from_cmd_err)?;
    let mut leavers_error = None;
    if let Some(sync) = state.sync.as_ref() {
        sync.name_failed_tries(&mut res);
        let mut storage = HostStoragePort::new(host);
        // Keep the list usable if computing folder-move leavers fails, and return the
        // error so the caller logs it (sync never reads leaver names and skips leaver
        // resolution when every folder move is waiting for a new folder).
        if request.with_leavers
            && let Err(err) = name_leavers(&sync.engine, &mut storage, &mut res)
        {
            res.intent_leavers.clear();
            leavers_error = Some(err.to_string());
        }
    }
    let (orphaned_document_count, retained_recovery_folder_count, total_count) = (
        usize_to_u64(res.orphaned_document_count),
        usize_to_u64(res.retained_recovery_folder_count),
        usize_to_u64(res.total_count),
    );
    let orphaned_document_ids = std::mem::take(&mut res.orphaned_document_ids);
    let retained_recovery_folder_ids = std::mem::take(&mut res.retained_recovery_folder_ids);
    Ok(ListPendingWritesResponse {
        items: build_pending_write_items(res),
        orphaned_document_count,
        orphaned_document_ids,
        retained_recovery_folder_count,
        retained_recovery_folder_ids,
        total_count,
        leavers_error,
    })
}

#[cfg(test)]
#[path = "tests_pending_writes_view.rs"]
mod tests;
