//! Local changes that the server answers with an error of its own, such as a `500`. Such an
//! error can belong to the one change, and then the others must not wait for it.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_engine::auth::derive_stable_document_id;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::SyncError;
use tearleads_proto::engine::v1::{
    ListPendingWritesRequest, ListPendingWritesResponse, PendingWriteItem, PendingWriteObjectKind,
    PendingWriteOperation, PendingWriteOperationKind,
};

use crate::documents::tests_foreign_doc_create::seed_local_doc;
use crate::documents::tests_moved_note_place::nothing_listed;
use crate::host_bridge::{EngineHostCallbacks as _, HostStoragePort, format_epoch_ms_iso};
use crate::queries::commands_pending_writes::{
    PendingAttachmentRow, PendingWritesCoreResult, QueuedUpdateRow,
};
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::remote::tests_remote_mutations_fixtures::build_doc_create_ack;
use crate::session_state::WasmEngineState;
use crate::sync::intents::sync_intent_select::{SelectedIntent, select_next_eligible_intent};
use crate::sync::intents::tests_create_adoption_recovery::create_child_id;
use crate::sync::intents::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::sync::tests_live_sync::{ORG_ID, setup_acknowledged_engine};
use crate::sync::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};
use crate::test_host::NativeCallbackHost;
use crate::tests_proto_dispatch::call_proto;

const FIRST: &str = "00000000-0000-4000-8000-0000000000a1";
const SECOND: &str = "00000000-0000-4000-8000-0000000000b2";
const LIST: &str = "tearleads.engine.v1.EngineQueryService/ListPendingWrites";

/// A signed-in device whose server has the root folder and nothing else.
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    root: Value,
    step: Value,
}

/// A change that the device tries to send.
struct Try {
    request_id: u64,
    at_ms: u64,
    object_id: String,
    body: Value,
}

fn op_of(item: &PendingWriteItem, kind: PendingWriteOperationKind) -> &PendingWriteOperation {
    item.operations.iter().find(|op| op.kind() == kind).unwrap()
}

fn last_try_of(op: &PendingWriteOperation) -> Option<(String, String)> {
    Some((op.last_try_error.clone()?, op.last_attempted_at.clone()?))
}

fn boom_at(at_ms: u64) -> (String, String) {
    (
        "HTTP 500 (None): boom".to_owned(),
        format_epoch_ms_iso(at_ms),
    )
}

fn busy() -> SyncError {
    SyncError::http_status(503, None, "busy".to_owned(), None, None)
}

impl Device {
    fn new() -> Self {
        let (host, mut state, actor) = setup_acknowledged_engine();
        upsert_root(&host, &mut state);
        let document_id = "30000000-0000-4000-8000-000000000091";
        let root = build_doc_projection_fixture(&host, ORG_ID, ROOT_ID, document_id, &actor);
        Self {
            host,
            state,
            root: root.projection,
            step: json!({}),
        }
    }

    fn pause(&mut self, paused: bool) {
        let pause = json!({ "organizationId": ORG_ID, "paused": paused });
        let _ = call_ok(&self.host, &mut self.state, "setOrgSyncPause", &pause);
    }

    /// What the device sends next.
    fn next_intent(&self) -> SelectedIntent {
        let sync = self.state.sync.as_ref().unwrap();
        select_next_eligible_intent(sync, &self.host).unwrap()
    }

    fn write_note(&mut self, local_id: &str) {
        seed_local_doc(&self.host, &mut self.state, local_id, local_id);
        self.host.advance_ms(1_000);
    }

    /// Lets the device go on until it sends a change, and answers what it reads before.
    fn next_try(&mut self) -> Try {
        for _ in 0..400 {
            let Some((request_id, method, url, body)) = find_http_effect(&self.step) else {
                self.host.advance_ms(500);
                self.step = call_ok(&self.host, &mut self.state, "syncStep", &json!({}));
                continue;
            };
            if url.contains("/containers/writer-projections/query") {
                let batch = wrap_container_projection_batch(&self.root, ROOT_ID);
                self.answer(request_id, 200, &batch);
                continue;
            }
            assert_eq!(method, "POST", "{url}");
            let event = body.pointer("/event/objectId");
            let object_id = event.or_else(|| body.pointer("/container/event/objectId"));
            return Try {
                request_id,
                at_ms: self.host.now_ms(),
                object_id: object_id.and_then(Value::as_str).unwrap_or(&url).to_owned(),
                body,
            };
        }
        panic!("the device sends nothing any more");
    }

    fn answer(&mut self, request_id: u64, status: u16, body: &Value) {
        self.step = deliver_http_json(&self.host, &mut self.state, request_id, status, body);
    }

    fn fail(&mut self, sent: &Try) {
        self.answer(sent.request_id, 500, &json!({ "error": "boom" }));
    }

    fn queue(&mut self) -> ListPendingWritesResponse {
        let request = ListPendingWritesRequest::default();
        call_proto(&self.host, &mut self.state, LIST, &request).unwrap()
    }

    fn queued_note(&mut self, local_id: &str) -> Option<PendingWriteItem> {
        let items = self.queue().items;
        items.into_iter().find(|row| {
            row.object_kind() == PendingWriteObjectKind::Document && row.local_id == local_id
        })
    }

    fn reads_the_queue_again(&self) -> bool {
        let effects = self.step["effects"].as_array().unwrap();
        effects.iter().any(|effect| {
            let keys = effect["sliceKeys"].as_array();
            keys.is_some_and(|keys| keys.contains(&json!("sync-queues")))
        })
    }
}

#[test]
fn a_new_note_that_the_server_fails_on_holds_up_no_other() {
    let mut device = Device::new();
    device.write_note(FIRST);
    device.write_note(SECOND);

    let sent = device.next_try();
    assert_eq!(sent.object_id, derive_stable_document_id(FIRST));
    device.fail(&sent);

    let sent = device.next_try();
    assert_eq!(sent.object_id, derive_stable_document_id(SECOND));
    let accepted = build_doc_create_ack(&sent.body);
    device.answer(sent.request_id, 200, &accepted);
    let writes = device.queue();
    assert!(writes.items.iter().all(|row| {
        row.object_kind() != PendingWriteObjectKind::Document
            || row.local_id != SECOND
            || row.remote_id.is_some()
    }));

    let sent = device.next_try();
    assert_eq!(
        sent.object_id,
        derive_stable_document_id(FIRST),
        "it is not given up"
    );
}

#[test]
fn a_server_that_fails_on_everything_gets_no_more_requests_than_for_one_note() {
    let tries = |notes: &[&str]| {
        let mut device = Device::new();
        for note in notes {
            device.write_note(note);
        }
        let mut waits = Vec::new();
        let mut sent = Vec::new();
        let mut before = None;
        for _ in 0..6 {
            let next = device.next_try();
            waits.extend(before.map(|before| next.at_ms - before));
            before = Some(next.at_ms);
            device.fail(&next);
            sent.push(next.object_id);
        }
        (sent, waits)
    };
    let (_, waits_of_one) = tries(&[FIRST]);
    let (sent, waits) = tries(&[FIRST, SECOND]);
    assert_eq!(waits, waits_of_one);
    assert!(waits.is_sorted() && waits[4] >= 30_000, "{waits:?}");
    let [first, second] = [FIRST, SECOND].map(derive_stable_document_id);
    let in_turns = [&first, &second, &first, &second, &first, &second];
    assert_eq!(sent.iter().collect::<Vec<_>>(), in_turns);
}

#[test]
fn the_write_queue_shows_how_the_last_try_ended() {
    let mut device = Device::new();
    device.write_note(FIRST);
    device.write_note(SECOND);
    let sent = device.next_try();
    device.fail(&sent);
    assert!(device.reads_the_queue_again());

    let failed = device.queued_note(FIRST).unwrap();
    let update_op = op_of(&failed, PendingWriteOperationKind::Update);
    assert_eq!(last_try_of(update_op), Some(boom_at(sent.at_ms)));
    // Nothing is refused, so the note does not ask its user for anything.
    assert_eq!(failed.primary_refusal_code, None);
    assert_eq!(update_op.last_error, None);
    let untried = device.queued_note(SECOND).unwrap();
    assert_eq!(
        last_try_of(op_of(&untried, PendingWriteOperationKind::Update)),
        None
    );

    let sent = device.next_try();
    device.fail(&sent);
    let sent = device.next_try();
    assert_eq!(sent.object_id, derive_stable_document_id(FIRST));
    let accepted = build_doc_create_ack(&sent.body);
    device.answer(sent.request_id, 200, &accepted);
    let cleared_try = device
        .queued_note(FIRST)
        .and_then(|row| last_try_of(op_of(&row, PendingWriteOperationKind::Update)));
    assert_eq!(cleared_try, None);
}

#[test]
fn a_new_folder_that_the_server_fails_on_holds_up_no_note() {
    let mut device = Device::new();
    let folder = create_child_id(&device.host, &mut device.state, ROOT_ID, "Folder");
    device.write_note(FIRST);
    let sent = device.next_try();
    assert_eq!(sent.object_id, folder);
    device.fail(&sent);

    let writes = device.queue();
    let folder_item = writes
        .items
        .iter()
        .find(|it| it.object_kind() == PendingWriteObjectKind::Container && it.local_id == folder)
        .unwrap();
    let create = op_of(folder_item, PendingWriteOperationKind::Create);
    assert_eq!(last_try_of(create), Some(boom_at(sent.at_ms)));
    // An error of the intent itself would be shown as a refusal.
    assert_eq!(create.last_error, None);
    assert_eq!(create.refusal_code, None);

    let sent = device.next_try();
    assert_eq!(sent.object_id, derive_stable_document_id(FIRST));
}

#[test]
fn what_is_in_a_folder_waits_for_it_however_often_it_failed() {
    let mut device = Device::new();
    let folder = create_child_id(&device.host, &mut device.state, ROOT_ID, "Folder");
    let inner = create_child_id(&device.host, &mut device.state, &folder, "Inner");
    assert_ne!(folder, inner);
    device.write_note(FIRST);
    let moved = json!({
        "localId": FIRST, "sourceContainerId": ROOT_ID, "targetContainerId": folder,
        "replaceLinkedContainers": true,
    });
    let moved = call_ok(&device.host, &mut device.state, "relinkDocument", &moved);
    assert_eq!(moved["changed"], true);
    for _ in 0..4 {
        let sent = device.next_try();
        assert_eq!(sent.object_id, folder);
        device.fail(&sent);
    }
}

#[test]
fn a_note_that_keeps_failing_does_not_keep_a_folder_from_its_listing() {
    let mut device = Device::new();
    device.write_note(FIRST);
    let sent = device.next_try();
    device.fail(&sent);
    let folder = create_child_id(&device.host, &mut device.state, ROOT_ID, "Folder");
    let mut storage = HostStoragePort::new(&device.host);
    let hold = r#"UPDATE "local_intents" SET hold_kind = 'awaiting_parent_listing',
                  hold_since = '2099-01-01T00:00:00.000Z' WHERE subject_id = ?1"#;
    let _ = tearleads_client::ports::StoragePort::exec(
        &mut storage,
        &tearleads_client::ports::SqlQuery {
            sql: hold.to_owned(),
            bindings: vec![tearleads_client::ports::SqlValue::Text(folder)],
        },
    )
    .unwrap();
    let sync = device.state.sync.as_ref().unwrap();
    let selected = select_next_eligible_intent(sync, &device.host).unwrap();
    let SelectedIntent::RunAgain { parent_id, .. } = selected else {
        panic!("expected the note that failed");
    };
    assert_eq!(parent_id.as_deref(), Some(ROOT_ID));
}

#[test]
fn the_write_queue_shows_a_failed_update_of_a_note_that_the_server_has() {
    let mut device = Device::new();
    device.write_note(FIRST);
    let sent = device.next_try();
    let accepted = build_doc_create_ack(&sent.body);
    device.answer(sent.request_id, 200, &accepted);
    seed_local_doc(&device.host, &mut device.state, FIRST, "changed");
    let document_id = derive_stable_document_id(FIRST);
    let err = busy();
    let now_ms = device.host.now_ms();
    let engine = &mut device.state.sync.as_mut().unwrap().engine;
    engine.settle_failed_lane(&format!("doc:{document_id}"), 0, now_ms, &err);

    let row = device.queued_note(FIRST).unwrap();
    assert_eq!(row.remote_id, Some(document_id));
    let update_op = op_of(&row, PendingWriteOperationKind::Update);
    assert_eq!(
        last_try_of(update_op),
        Some((err.to_string(), format_epoch_ms_iso(now_ms)))
    );
}

#[test]
fn a_change_that_has_to_wait_keeps_how_its_last_try_ended() {
    let mut device = Device::new();
    device.write_note(FIRST);
    let sent = device.next_try();
    device.fail(&sent);
    device.pause(true);
    device.host.advance_ms(120_000);
    assert!(matches!(device.next_intent(), SelectedIntent::None));
    let _ = call_ok(&device.host, &mut device.state, "syncStep", &json!({}));

    device.pause(false);
    let failed = device.queued_note(FIRST).unwrap();
    let update_op = op_of(&failed, PendingWriteOperationKind::Update);
    assert_eq!(last_try_of(update_op), Some(boom_at(sent.at_ms)));
}

#[test]
fn a_folder_made_while_its_organization_is_paused_is_sent_afterwards() {
    let mut device = Device::new();
    device.pause(true);
    let folder = create_child_id(&device.host, &mut device.state, ROOT_ID, "Folder");
    assert!(matches!(device.next_intent(), SelectedIntent::None));

    device.pause(false);
    let mut sent = device.next_try();
    // It looks first for what others have made meanwhile.
    while sent.object_id.ends_with("/query") {
        device.answer(sent.request_id, 200, &nothing_listed(&sent.body));
        sent = device.next_try();
    }
    assert_eq!(sent.object_id, folder);
}

/// Each of them is sent by a lane of its own, whose failure is shown.
fn shown_after_a_failure_of(lane: &str) -> [Option<super::FailedTry>; 2] {
    let mut device = Device::new();
    let sync = device.state.sync.as_mut().unwrap();
    sync.engine.settle_failed_lane(lane, 0, 7_000, &busy());
    last_tries_of_a_name_and_a_file(sync, Some("note-on-server"))
}

fn last_tries_of_a_name_and_a_file(
    sync: &crate::sync::sync_runtime::WasmSyncRuntime,
    note_on_server: Option<&str>,
) -> [Option<super::FailedTry>; 2] {
    let name = QueuedUpdateRow {
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: "folder".to_owned(),
        document_id: Some("name".to_owned()),
        container_id: None,
        organization_id: None,
        title: None,
        oldest_created_at: None,
        newest_created_at: None,
        update_count: 1,
        sync_failure_code: None,
        sync_failure_message: None,
        sync_failure_attempted_at: None,
        last_try: None,
    };
    let file = PendingAttachmentRow {
        local_id: FIRST.to_owned(),
        name: "photo.png".to_owned(),
        byte_length: 1,
        created_at: format_epoch_ms_iso(1_000),
        document_id: note_on_server.map(str::to_owned),
        container_id: None,
        organization_id: None,
        title: None,
        sync_failure_code: None,
        document_has_sync_failure: false,
        last_try: None,
    };
    let mut writes = PendingWritesCoreResult {
        queued_updates: vec![name],
        pending_attachments: vec![file],
        local_intents: Vec::new(),
        orphaned_document_count: 0,
        orphaned_document_ids: Vec::new(),
        retained_recovery_folder_count: 0,
        retained_recovery_folder_ids: Vec::new(),
        total_count: 2,
        held_places: Vec::new(),
        intent_organization_ids: tearleads_core::canonical::StringMap::new(),
        intent_last_tries: tearleads_core::canonical::StringMap::new(),
        intent_leavers: tearleads_core::canonical::StringMap::new(),
    };
    sync.name_failed_tries(&mut writes);
    [
        writes.queued_updates.pop().and_then(|row| row.last_try),
        writes
            .pending_attachments
            .pop()
            .and_then(|row| row.last_try),
    ]
}

fn busy_at_seven() -> super::FailedTry {
    super::FailedTry {
        message: busy().to_string(),
        failed_at_ms: 7_000,
    }
}

#[test]
fn the_write_queue_shows_a_failed_folder_name() {
    assert_eq!(
        shown_after_a_failure_of("meta:folder:name"),
        [Some(busy_at_seven()), None]
    );
}

#[test]
fn the_write_queue_shows_a_failed_file() {
    assert_eq!(
        shown_after_a_failure_of("blob:note-on-server"),
        [None, Some(busy_at_seven())]
    );
}

#[test]
fn a_note_that_the_user_asks_for_does_not_wait_for_its_turn() {
    let mut device = Device::new();
    device.write_note(FIRST);
    device.write_note(SECOND);
    for note in [FIRST, SECOND] {
        let sent = device.next_try();
        assert_eq!(sent.object_id, derive_stable_document_id(note));
        device.fail(&sent);
    }
    let sync = device.state.sync.as_mut().unwrap();
    sync.wake_item_for_manual_retry(&device.host, SECOND)
        .unwrap();
    let sent = device.next_try();
    assert_eq!(sent.object_id, derive_stable_document_id(SECOND));
}

#[test]
fn the_write_queue_shows_at_a_file_that_its_new_note_failed() {
    let mut device = Device::new();
    device.write_note(FIRST);
    let sent = device.next_try();
    device.fail(&sent);
    let sync = device.state.sync.as_ref().unwrap();
    let [name, file] = last_tries_of_a_name_and_a_file(sync, None);
    assert_eq!(name, None);
    assert_eq!(file.unwrap().failed_at_ms, sent.at_ms);
}

#[path = "tests_failed_beside_listing.rs"]
mod beside_listing;
