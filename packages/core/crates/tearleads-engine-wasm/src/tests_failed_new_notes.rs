//! Local changes that the server answers with an error of its own, such as a `500`. Such an
//! error can belong to the one change, and then the others must not wait for it.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_engine::auth::derive_stable_document_id;
use tearleads_engine::sync::SyncError;
use tearleads_proto::engine::v1::{
    FailedTry, ListPendingWritesRequest, ListPendingWritesResponse, LocalIntentSummary,
    PendingQueuedUpdateItem,
};

use crate::host_bridge::{EngineHostCallbacks as _, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;
use crate::sync_intent_select::{SelectedIntent, select_next_eligible_intent};
use crate::test_host::NativeCallbackHost;
use crate::tests_create_adoption_recovery::create_child_id;
use crate::tests_foreign_doc_create::seed_local_doc;
use crate::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::tests_live_sync::{ORG_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};
use crate::tests_mutations::{ROOT_ID, upsert_root};
use crate::tests_proto_dispatch::call_proto;
use crate::tests_remote_mutations_fixtures::build_doc_create_ack;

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

fn boom_at(at_ms: u64) -> FailedTry {
    FailedTry {
        error: "HTTP 500 (None): boom".to_owned(),
        failed_at: format_epoch_ms_iso(at_ms),
    }
}

impl Device {
    fn new() -> Self {
        let (host, mut state, actor) = setup_authed_engine(true);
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

    fn queued_note(&mut self, local_id: &str) -> Option<PendingQueuedUpdateItem> {
        let queued = self.queue().queued_updates;
        queued.into_iter().find(|row| row.local_id == local_id)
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
    assert!(
        writes
            .queued_updates
            .iter()
            .all(|row| row.local_id != SECOND || row.document_id.is_some())
    );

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
    assert_eq!(failed.last_try, Some(boom_at(sent.at_ms)));
    // Nothing is refused, so the note does not ask its user for anything.
    assert_eq!(failed.sync_failure_code, None);
    assert_eq!(failed.sync_failure_message, None);
    let untried = device.queued_note(SECOND).unwrap();
    assert_eq!(untried.last_try, None);

    let sent = device.next_try();
    device.fail(&sent);
    let sent = device.next_try();
    assert_eq!(sent.object_id, derive_stable_document_id(FIRST));
    let accepted = build_doc_create_ack(&sent.body);
    device.answer(sent.request_id, 200, &accepted);
    let row = device.queued_note(FIRST);
    assert_eq!(row.and_then(|row| row.last_try.clone()), None);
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
    let is_create = |it: &&LocalIntentSummary| it.subject_id == folder;
    let create = writes.local_intents.iter().find(is_create).unwrap();
    let last_try = writes.intent_last_tries.get(&create.id);
    assert_eq!(last_try, Some(&boom_at(sent.at_ms)));
    // An error of the intent itself would be shown as a refusal.
    assert_eq!(create.last_error, None);
    assert_eq!(create.failure_code, None);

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
    let err = SyncError::HttpStatus {
        status: 503,
        code: None,
        message: "busy".to_owned(),
        retry_after_ms: None,
        body: None,
    };
    let now_ms = device.host.now_ms();
    let engine = &mut device.state.sync.as_mut().unwrap().engine;
    engine.settle_failed_lane(&format!("doc:{document_id}"), 0, now_ms, &err);

    let row = device.queued_note(FIRST).unwrap();
    assert_eq!(row.document_id, Some(document_id));
    let last_try = FailedTry {
        error: err.to_string(),
        failed_at: format_epoch_ms_iso(now_ms),
    };
    assert_eq!(row.last_try, Some(last_try));
}
