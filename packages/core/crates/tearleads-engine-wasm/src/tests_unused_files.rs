//! When a session deletes the files that nothing uses, and which files the app stores
//! can become such files at all.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::unused_files::{
    list_orphan_blob_reclaims, queue_orphan_blob_reclaims,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{WriteBlobRequest, WriteBlobResponse};

use super::{
    FILES_PER_RUN, FIRST_RUN_DELAY_MS, NEXT_ROUND_DELAY_MS, NEXT_RUN_DELAY_MS, UnusedFilesEvent,
    UnusedFilesSchedule, transition_unused_files,
};
use crate::host_bridge::{EngineHostCallbacks as _, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::sync_effects::PendingHttpOp;
use crate::sync_state::DriverEvent;
use crate::test_host::NativeCallbackHost;
use crate::tests::test_blob_key_b64;
use crate::tests_http_slots::timer;
use crate::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, setup_authed_engine, start_authed_engine,
};
use crate::tests_live_sync_fixtures::{LiveActor, call_ok};
use crate::tests_proto_dispatch::call_proto;

/// One device, with the app running on it.
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    actor: LiveActor,
}

impl Device {
    fn new() -> Self {
        let (host, state, actor) = setup_authed_engine(false);
        let mut device = Self { host, state, actor };
        device.start();
        device
    }

    fn start(&mut self) {
        let key = json!({ "blobKeyBase64": test_blob_key_b64(), "blobNamespace": "unused-files" });
        let _ = self.call("installBlobKey", &key);
        let _ = self.sync();
    }

    /// Closes the app and starts it again.
    fn restart(&mut self) {
        self.state = start_authed_engine(&self.host, &self.actor, false);
        self.start();
    }

    fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    /// Sends a request that is not answered yet.
    fn ask_the_server(&mut self) -> u64 {
        let sync = self.state.sync.as_mut().unwrap();
        let request_id = sync.driver.alloc_request_id();
        let request = DriverEvent::StartHttp(PendingHttpOp::MintWsTicket { request_id });
        sync.driver.transition(request, &mut Vec::new());
        request_id
    }

    /// When the round that is under way wants to go on.
    fn wakeup_ms(&self) -> Option<u64> {
        let sync = self.state.sync.as_ref().unwrap();
        sync.unused_files_wakeup_ms(self.host.now_ms())
    }

    fn lose_answers(&mut self) -> Vec<u64> {
        let status = self.call("syncStatus", &json!({}));
        let asked: Vec<u64> = serde_json::from_value(status["activeHttpRequestIds"].clone())
            .unwrap_or_else(|err| panic!("{err}: {status}"));
        for id in &asked {
            let lost = json!({ "requestId": id, "message": "offline" });
            let _ = self.call("syncDeliverHttpError", &lost);
        }
        asked
    }

    /// Runs the sync until it asks the server for nothing more.
    fn sync(&mut self) -> Value {
        for _ in 0..50 {
            let status = self.call("syncStep", &json!({}));
            if self.lose_answers().is_empty() {
                return status;
            }
        }
        panic!("the sync never rests");
    }

    fn sync_after(&mut self, delay_ms: u64) -> Value {
        self.host.advance_ms(delay_ms);
        self.sync()
    }

    /// Has the app store a file, as it does before it adds the file to a note.
    fn store(&mut self, storage_key: &str) {
        let request = WriteBlobRequest {
            storage_key: storage_key.to_owned(),
            data: b"bytes".to_vec(),
            encryption: None,
        };
        let method = "tearleads.engine.v1.EngineBlobService/WriteBlob";
        let _: WriteBlobResponse =
            call_proto(&self.host, &mut self.state, method, &request).unwrap();
        assert!(self.has(storage_key));
    }

    /// Adds the stored file to a note.
    fn attach(&mut self, storage_key: &str) {
        let sha = hex_lower(&sha256_bytes(b"bytes"));
        let file = json!({
            "slotId": "slot-1", "storageKey": storage_key, "name": "a.txt",
            "mimeType": "text/plain", "byteLength": 5, "contentSha256": sha,
        });
        let _ = self.call(
            "saveDocument",
            &json!({
                "appKind": "documents", "localId": "l-note", "documentId": DOC_ID,
                "containerId": CTR_ID, "organizationId": ORG_ID, "documentKind": "note",
                "title": "Note", "text": "See the file", "runtimePeerSeed": RUNTIME_SEED,
                "attachments": [file],
            }),
        );
    }

    /// Leaves files behind that an earlier session queued.
    fn left_over(&mut self, storage_keys: &[String]) {
        for key in storage_keys {
            let mut blobs = self.host.blobs.borrow_mut();
            let _ = blobs.insert(key.clone(), b"bytes".to_vec());
        }
        queue_orphan_blob_reclaims(&mut HostStoragePort::new(&self.host), storage_keys).unwrap();
    }

    fn has(&self, storage_key: &str) -> bool {
        self.host.blobs.borrow().contains_key(storage_key)
    }

    fn queued(&self) -> Vec<String> {
        list_orphan_blob_reclaims(&mut HostStoragePort::new(&self.host), None, 100).unwrap()
    }
}

fn local_key(digit: char) -> String {
    format!("blob-local-{}", digit.to_string().repeat(64))
}

#[test]
fn a_file_that_was_never_attached_goes_in_the_next_session() {
    let mut device = Device::new();
    let (attached, forgotten) = (local_key('a'), local_key('b'));
    device.store(&attached);
    device.store(&forgotten);
    assert_eq!(device.queued(), [attached.clone(), forgotten.clone()]);
    device.attach(&attached);
    assert_eq!(device.queued(), std::slice::from_ref(&forgotten));
    let _ = device.sync_after(FIRST_RUN_DELAY_MS + NEXT_ROUND_DELAY_MS);
    assert!(device.has(&forgotten), "the edit can still come");

    device.restart();
    let _ = device.sync_after(FIRST_RUN_DELAY_MS - 1);
    assert!(device.has(&forgotten), "in the first minutes");
    let _ = device.sync_after(1);
    assert!(!device.has(&forgotten));
    assert!(device.has(&attached));
    assert_eq!(device.queued(), Vec::<String>::new());
}

/// The app can still be about to attach it after the user signed in once more.
#[test]
fn a_file_of_this_session_stays_when_the_sign_in_changes() {
    let mut device = Device::new();
    device.store(&local_key('a'));
    let _ = device.call("clearSession", &json!({}));
    assert!(device.state.stored_files.contains(&local_key('a')));
}

#[test]
fn a_file_that_the_app_stores_for_itself_is_not_queued() {
    let mut device = Device::new();
    let thumbnail = format!("{}@small", local_key('a'));
    for storage_key in ["shell/desktop-state.json", &thumbnail] {
        device.store(storage_key);
    }
    assert_eq!(device.queued(), Vec::<String>::new());
}

#[test]
fn deleting_the_local_copy_of_a_note_queues_nothing() {
    for (deletes_files, is_left) in [(false, true), (true, false)] {
        let mut device = Device::new();
        device.store(&local_key('a'));
        device.attach(&local_key('a'));
        let deleted = device.call(
            "deleteDocument",
            &json!({ "localId": "l-note", "force": true, "purgeBlobs": deletes_files }),
        );
        assert_eq!(deleted["deleted"], true, "{deleted}");
        assert_eq!(device.queued(), Vec::<String>::new());
        assert_eq!(device.has(&local_key('a')), is_left);
    }
}

#[test]
fn nothing_is_deleted_while_a_request_is_in_flight() {
    let mut device = Device::new();
    let left_over = local_key('a');
    device.left_over(std::slice::from_ref(&left_over));
    let request_id = device.ask_the_server();
    device.host.advance_ms(FIRST_RUN_DELAY_MS);
    let _ = device.call("syncStep", &json!({}));
    assert!(device.has(&left_over));
    assert!(device.lose_answers().contains(&request_id));
    let _ = device.sync();
    assert!(!device.has(&left_over));
}

#[test]
fn a_long_queue_goes_a_few_files_at_a_time_and_wakes_the_runtime_itself() {
    let mut device = Device::new();
    let left_over: Vec<String> = (0..=2 * FILES_PER_RUN)
        .map(|n| format!("blob-{n:03}"))
        .collect();
    device.left_over(&left_over);
    let status = device.sync_after(FIRST_RUN_DELAY_MS);
    assert_eq!(device.queued(), left_over[FILES_PER_RUN..]);
    for rest in [&left_over[2 * FILES_PER_RUN..], &[]] {
        let due_ms = device.host.now_ms() + NEXT_RUN_DELAY_MS;
        assert_eq!(device.wakeup_ms(), Some(due_ms), "{status}");
        let _ = device.sync_after(NEXT_RUN_DELAY_MS - 1);
        assert_ne!(device.queued(), rest);
        let _ = device.sync_after(1);
        assert_eq!(device.queued(), rest);
        assert!(rest.iter().all(|key| device.has(key)));
    }
    let left = left_over.iter().filter(|key| device.has(key)).count();
    assert_eq!(left, 0);
    assert_eq!(device.wakeup_ms(), None);
}

/// The answer brings the runtime back. A timer that is due already would go off again
/// and again until then.
#[test]
fn a_round_that_waits_for_an_answer_sets_no_timer() {
    let mut device = Device::new();
    let left_over: Vec<String> = (0..=FILES_PER_RUN).map(|n| format!("blob-{n}")).collect();
    device.left_over(&left_over);
    let _ = device.sync_after(FIRST_RUN_DELAY_MS);
    let _ = device.ask_the_server();
    device.host.advance_ms(NEXT_RUN_DELAY_MS - 1);
    assert_eq!(device.wakeup_ms(), Some(device.host.now_ms() + 1));
    device.host.advance_ms(1);
    assert_eq!(device.wakeup_ms(), None);
}

#[test]
fn a_round_that_goes_on_sets_the_timer() {
    let mut device = Device::new();
    let left_over: Vec<String> = (0..=FILES_PER_RUN).map(|n| format!("blob-{n}")).collect();
    device.left_over(&left_over);
    let _ = device.sync_after(FIRST_RUN_DELAY_MS - 1);
    device.host.advance_ms(1);
    let status = device.call("syncStep", &json!({}));
    assert_eq!(device.queued().len(), 1);
    let (_, delay_ms) = timer(&status);
    assert_eq!(delay_ms, NEXT_RUN_DELAY_MS, "{status}");
}

/// Otherwise an import would keep all other files from being deleted.
#[test]
fn the_files_of_this_session_do_not_hold_up_those_after_them() {
    let mut device = Device::new();
    let stored: Vec<String> = "0123456789".chars().map(local_key).collect();
    assert!(stored.len() > FILES_PER_RUN);
    for key in &stored {
        device.store(key);
    }
    device.left_over(&[local_key('a')]);
    let _ = device.sync_after(FIRST_RUN_DELAY_MS);
    let _ = device.sync_after(NEXT_RUN_DELAY_MS);
    assert!(!device.has(&local_key('a')));
    assert_eq!(device.queued(), stored);
    assert!(stored.iter().all(|key| device.has(key)));
}

#[test]
fn the_schedule_goes_round_by_round() {
    let now_ms = 1_000;
    let syncs = || UnusedFilesEvent::Syncs { now_ms };
    let ran = |next_after: Option<&str>| UnusedFilesEvent::RunEnded {
        now_ms,
        next_after: next_after.map(str::to_owned),
    };
    let between = |delay_ms| UnusedFilesSchedule::BetweenRounds {
        from_ms: now_ms + delay_ms,
    };
    let in_round = |after: &str| UnusedFilesSchedule::InRound {
        from_ms: now_ms + NEXT_RUN_DELAY_MS,
        after: after.to_owned(),
    };
    let new = UnusedFilesSchedule::NotStarted;
    for (state, event, expected) in [
        (new.clone(), syncs(), between(FIRST_RUN_DELAY_MS)),
        (new.clone(), ran(Some("k1")), new),
        (between(5), syncs(), between(5)),
        (in_round("k1"), syncs(), in_round("k1")),
        (between(5), ran(Some("k1")), in_round("k1")),
        (in_round("k1"), ran(Some("k2")), in_round("k2")),
        (in_round("k1"), ran(None), between(NEXT_ROUND_DELAY_MS)),
        (between(5), ran(None), between(NEXT_ROUND_DELAY_MS)),
    ] {
        let case = format!("{state:?} {event:?}");
        assert_eq!(transition_unused_files(state, event), expected, "{case}");
    }
}
