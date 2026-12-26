//! Tests for finished pending-write queue assembly (`ListPendingWrites`) and
//! per-document sync-state resolution (`LoadDocumentSyncState`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::HashMap;

use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
};
use tearleads_engine::editing::{CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND};
use tearleads_proto::engine::v1::{
    PendingLeaver, PendingWriteObjectKind, PendingWriteOperation, PendingWriteOperationKind,
    PendingWriteStatus,
};

use super::build_pending_write_items;
use crate::commands_held_places::HeldPlaceRow;
use crate::commands_pending_writes::{
    PendingAttachmentRow, PendingWritesCoreResult, QueuedUpdateRow,
};
use crate::host_bridge::format_epoch_ms_iso;
use crate::sync_failed_tries::FailedTry;

const AT: &str = "2026-04-08T00:00:00.000Z";
const REASON: &str = "folder_move_refused";
const MOVE_ERROR: &str = "The move was refused.";

fn empty_core() -> PendingWritesCoreResult {
    PendingWritesCoreResult {
        queued_updates: Vec::new(),
        pending_attachments: Vec::new(),
        local_intents: Vec::new(),
        orphaned_document_count: 0,
        orphaned_document_ids: Vec::new(),
        retained_recovery_folder_count: 0,
        retained_recovery_folder_ids: Vec::new(),
        total_count: 1,
        held_places: Vec::new(),
        intent_organization_ids: HashMap::new(),
        intent_last_tries: HashMap::new(),
        intent_leavers: HashMap::new(),
    }
}

fn text_row() -> QueuedUpdateRow {
    QueuedUpdateRow {
        app_kind: DOCUMENTS_APP_KIND.to_owned(),
        local_id: "note".to_owned(),
        document_id: Some("server-note".to_owned()),
        container_id: Some("folder".to_owned()),
        organization_id: Some("org".to_owned()),
        title: Some("Note".to_owned()),
        oldest_created_at: Some(AT.to_owned()),
        newest_created_at: Some(AT.to_owned()),
        update_count: 1,
        sync_failure_code: Some(REASON.to_owned()),
        sync_failure_message: None,
        sync_failure_attempted_at: None,
        last_try: None,
    }
}

fn file_row() -> PendingAttachmentRow {
    PendingAttachmentRow {
        local_id: "note".to_owned(),
        name: "file.txt".to_owned(),
        byte_length: 3,
        created_at: AT.to_owned(),
        document_id: Some("server-note".to_owned()),
        container_id: Some("folder".to_owned()),
        organization_id: Some("org".to_owned()),
        title: Some("Note".to_owned()),
        sync_failure_code: Some(REASON.to_owned()),
        document_has_sync_failure: false,
        last_try: None,
    }
}

fn moved_folder_intent() -> LocalIntentRecord {
    LocalIntentRecord {
        id: "entry".to_owned(),
        lane: LocalIntentLane::ContainerMove,
        intent_type: "container.move".to_owned(),
        subject_id: "moved-folder".to_owned(),
        local_id: None,
        target_container_id: "folder".to_owned(),
        source_container_id: Some("drafts".to_owned()),
        replace_linked_containers: false,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: LocalIntentSyncStatus::Pending,
        hold: LocalIntentHold::None,
        failure_code: Some(REASON.to_owned()),
        last_error: None,
        created_at: AT.to_owned(),
        updated_at: AT.to_owned(),
        last_attempted_at: None,
    }
}

fn moved_note_intent() -> LocalIntentRecord {
    LocalIntentRecord {
        id: "note-move".to_owned(),
        lane: LocalIntentLane::DocumentPlacement,
        intent_type: "document.move".to_owned(),
        subject_id: "server-note".to_owned(),
        local_id: Some("note".to_owned()),
        sync_status: LocalIntentSyncStatus::Denied,
        hold: LocalIntentHold::Held {
            kind: "placement_reconciled".to_owned(),
            since: AT.to_owned(),
        },
        failure_code: Some("write_access_denied".to_owned()),
        last_error: Some(MOVE_ERROR.to_owned()),
        ..moved_folder_intent()
    }
}

#[test]
fn unsynced_note_gets_create_op_org_fallback_and_last_try_fields() {
    let mut core = empty_core();
    let mut u = text_row();
    u.document_id = None;
    u.organization_id = None;
    u.sync_failure_attempted_at = Some("failed-at".to_owned());
    core.queued_updates.push(u);
    core.pending_attachments.push(file_row());
    let mut moved = moved_folder_intent();
    moved.last_attempted_at = Some("tried-at".to_owned());
    core.local_intents.push(moved);
    let _ = core
        .intent_organization_ids
        .insert("entry".to_owned(), "other".to_owned());

    let items = build_pending_write_items(core);
    assert_eq!(items.len(), 2);
    // Later attachment filled missing organization_id.
    assert_eq!(items[0].organization_id.as_deref(), Some("org"));
    let kinds: Vec<_> = items[0]
        .operations
        .iter()
        .map(PendingWriteOperation::kind)
        .collect();
    assert_eq!(
        kinds,
        vec![
            PendingWriteOperationKind::Create,
            PendingWriteOperationKind::Update,
            PendingWriteOperationKind::Attachment,
        ]
    );
    assert_eq!(
        items[0].operations[0].last_attempted_at.as_deref(),
        Some("failed-at")
    );
    assert_eq!(
        items[0].operations[1].last_attempted_at.as_deref(),
        Some("failed-at")
    );
    assert_eq!(items[0].operations[2].last_attempted_at, None);
    assert_eq!(items[1].organization_id.as_deref(), Some("other"));
    assert_eq!(
        items[1].operations[0].last_attempted_at.as_deref(),
        Some("tried-at")
    );
}

#[test]
fn failed_try_stays_pending_and_does_not_become_last_error() {
    let mut core = empty_core();
    let failed = FailedTry {
        message: "HTTP 500".to_owned(),
        failed_at_ms: 7_000,
    };
    let mut u = text_row();
    u.sync_failure_code = None;
    u.last_try = Some(failed.clone());
    core.queued_updates.push(u);
    let mut f = file_row();
    f.sync_failure_code = None;
    f.last_try = Some(failed.clone());
    core.pending_attachments.push(f);
    let mut moved = moved_folder_intent();
    moved.failure_code = None;
    core.local_intents.push(moved);
    let _ = core.intent_last_tries.insert("entry".to_owned(), failed);

    let items = build_pending_write_items(core);
    let iso = format_epoch_ms_iso(7_000);
    for item in &items {
        assert_eq!(item.status(), PendingWriteStatus::Pending);
        for op in &item.operations {
            assert_eq!(op.status(), PendingWriteStatus::Pending);
            assert_eq!(op.last_error, None);
            assert_eq!(op.last_try_error.as_deref(), Some("HTTP 500"));
            assert_eq!(op.last_attempted_at.as_deref(), Some(iso.as_str()));
        }
    }
}

#[test]
fn attachment_updated_at_is_filled_only_by_later_write() {
    let mut file_only = empty_core();
    file_only.pending_attachments.push(file_row());
    let items = build_pending_write_items(file_only);
    assert_eq!(items[0].created_at.as_deref(), Some(AT));
    assert_eq!(items[0].updated_at, None);

    let mut with_move = empty_core();
    with_move.pending_attachments.push(file_row());
    let mut mv = moved_note_intent();
    mv.updated_at = "moved-at".to_owned();
    with_move.local_intents.push(mv);
    let items = build_pending_write_items(with_move);
    assert_eq!(items[0].updated_at.as_deref(), Some("moved-at"));
}

#[test]
fn move_fields_include_leaver_and_certain_return_container_only() {
    let mut core = empty_core();
    core.queued_updates.push(text_row());
    core.local_intents.push(moved_note_intent());
    core.local_intents.push(moved_folder_intent());
    let mut create_folder = moved_folder_intent();
    create_folder.id = "create-id".to_owned();
    create_folder.lane = LocalIntentLane::ContainerCreate;
    create_folder.intent_type = "container.create".to_owned();
    create_folder.subject_id = "new-folder".to_owned();
    create_folder.failure_code = None;
    core.local_intents.push(create_folder);
    let leaver = PendingLeaver {
        name: Some("Budget".to_owned()),
        is_folder: false,
        others: 1,
    };
    let _ = core
        .intent_leavers
        .insert("entry".to_owned(), leaver.clone());
    let _ = core
        .intent_leavers
        .insert("create-id".to_owned(), leaver.clone());

    let items = build_pending_write_items(core);
    let note_move = items[0]
        .operations
        .iter()
        .find(|op| op.kind() == PendingWriteOperationKind::Move)
        .unwrap();
    // Shown in "folder" via text_row + placement_reconciled hold -> certain.
    assert_eq!(note_move.return_container_id.as_deref(), Some("folder"));

    let folder_move = &items[1].operations[0];
    assert_eq!(folder_move.return_container_id.as_deref(), Some("drafts"));
    assert_eq!(folder_move.leaver, Some(leaver));

    // Container create is not a move, so leaver & return_container_id stay absent.
    let created = &items[2].operations[0];
    assert_eq!(created.kind(), PendingWriteOperationKind::Create);
    assert_eq!(created.leaver, None);
    assert_eq!(created.return_container_id, None);

    // Document move without placement_reconciled hold must not guess a return folder.
    let mut open_core = empty_core();
    open_core.queued_updates.push(text_row());
    let mut open_move = moved_note_intent();
    open_move.hold = LocalIntentHold::None;
    open_core.local_intents.push(open_move);
    let open_items = build_pending_write_items(open_core);
    let open_op = open_items[0]
        .operations
        .iter()
        .find(|op| op.kind() == PendingWriteOperationKind::Move)
        .unwrap();
    assert_eq!(open_op.return_container_id, None);

    // Document move with placement_reconciled but no waiting text has no shown_in folder.
    let mut intent_only = empty_core();
    intent_only.local_intents.push(moved_note_intent());
    let intent_only_items = build_pending_write_items(intent_only);
    assert_eq!(intent_only_items[0].operations[0].return_container_id, None);
}

#[test]
fn folder_move_refused_keeps_waiting_and_pending_own_failure_blocks_moves() {
    // Text, a file alone, and a folder move behind `folder_move_refused` stay Pending/waiting.
    let mut text_only = empty_core();
    text_only.queued_updates.push(text_row());
    let mut file_only = empty_core();
    file_only.pending_attachments.push(file_row());
    let mut folder_only = empty_core();
    folder_only.local_intents.push(moved_folder_intent());
    for core in [text_only, file_only, folder_only] {
        let items = build_pending_write_items(core);
        assert_eq!(items.len(), 1);
        let op = &items[0].operations[0];
        assert_eq!(
            (
                items[0].status(),
                items[0].category.as_deref(),
                items[0].primary_refusal_code.as_deref(),
                op.status(),
                op.refusal_code.as_deref(),
            ),
            (
                PendingWriteStatus::Pending,
                Some("waiting"),
                Some(REASON),
                PendingWriteStatus::Pending,
                Some(REASON),
            )
        );
    }

    // A Pending move with its own failure code becomes Blocked.
    let own_code = "ancestor_repair_inaccessible";
    for mut intent in [moved_folder_intent(), moved_note_intent()] {
        intent.sync_status = LocalIntentSyncStatus::Pending;
        intent.failure_code = Some(own_code.to_owned());
        let mut core = empty_core();
        core.local_intents.push(intent);
        let items = build_pending_write_items(core);
        let op = &items[0].operations[0];
        assert_eq!(
            (
                items[0].status(),
                items[0].primary_refusal_code.as_deref(),
                op.status(),
                op.refusal_code.as_deref(),
            ),
            (
                PendingWriteStatus::Blocked,
                Some(own_code),
                PendingWriteStatus::Blocked,
                Some(own_code),
            )
        );
    }
}

#[test]
fn own_refusal_leads_folder_move_refused_and_held_place_adds_create_when_alone() {
    let mut core = empty_core();
    core.queued_updates.push(text_row());
    let mut folder_text = text_row();
    folder_text.app_kind = CONTAINER_METADATA_APP_KIND.to_owned();
    folder_text.local_id = "moved-folder".to_owned();
    core.queued_updates.push(folder_text);
    core.pending_attachments.push(file_row());
    let mut fm = moved_folder_intent();
    fm.failure_code = Some("move_access_denied".to_owned());
    core.local_intents.push(fm);
    let mut dm = moved_note_intent();
    dm.failure_code = Some("move_access_denied".to_owned());
    core.local_intents.push(dm);
    core.held_places.push(HeldPlaceRow {
        app_kind: DOCUMENTS_APP_KIND.to_owned(),
        local_id: "held-only".to_owned(),
        held_path: "plans/shared//".to_owned(),
        container_ids: vec!["shared".to_owned(), "plans".to_owned()],
        container_names: vec![String::new(), "Plans".to_owned()],
    });

    let items = build_pending_write_items(core);
    assert_eq!(
        items[0].primary_refusal_code.as_deref(),
        Some("move_access_denied")
    );
    assert_eq!(
        items[1].primary_refusal_code.as_deref(),
        Some("move_access_denied")
    );
    let held = &items[2];
    assert_eq!(held.object_kind(), PendingWriteObjectKind::Document);
    assert_eq!(held.status(), PendingWriteStatus::Blocked);
    assert_eq!(
        held.primary_refusal_code.as_deref(),
        Some("folder_place_changed")
    );
    assert_eq!(held.category.as_deref(), Some("sync-problem"));
    assert_eq!(held.container_id.as_deref(), Some("plans"));
    assert_eq!(held.operations.len(), 1);
    assert_eq!(held.operations[0].kind(), PendingWriteOperationKind::Create);
    assert_eq!(held.operations[0].status(), PendingWriteStatus::Blocked);
    assert_eq!(
        held.held_place.as_ref().map(|h| h.held_path.as_str()),
        Some("plans/shared//")
    );
}
