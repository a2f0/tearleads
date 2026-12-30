//! A deletion with more in it than one workflow can do goes on in further runs,
//! and deletes what the user confirmed, no more and no less.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_engine::sync::mutations::purge_local_document_rows;

use crate::containers::tests_remote_purge::{
    CHILD, Meanwhile, PARENT, PurgeMock, TRASH, drive_purge_tape,
};
use crate::containers::tests_remote_purge_fixtures::TrashPurgeProjections;
use crate::containers::tests_remote_purge_placement::{
    HOME, SIGNED_TRASH, engine_with_trash_tree, failing, forbidden, not_found, run_purge, serving,
    shown_folder, signed_with,
};
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED};
use crate::sync::tests_live_sync_fixtures::{
    call_cmd, call_ok, deliver_http_json, find_http_effect,
};
use crate::test_host::NativeCallbackHost;

/// A Trash with documents that cannot be deleted, each for two requests, before
/// others that can. Two of the latter are in every one: `l-only` and `l-shared`.
pub(crate) struct LargeTrash {
    pub(crate) host: NativeCallbackHost,
    pub(crate) state: WasmEngineState,
    projs: TrashPurgeProjections,
    pub(crate) others: Value,
    proof: RefCell<Option<Value>>,
    /// Whether the server still has `l-shared` in `CHILD` as well as in `KEEP`.
    pub(crate) shared_is_linked: bool,
}

pub(crate) fn kept_id(n: usize) -> String {
    format!("30000000-0000-4000-8000-000000001{n:03}")
}

pub(crate) fn doomed_id(n: usize) -> String {
    format!("30000000-0000-4000-8000-000000002{n:03}")
}

impl LargeTrash {
    pub(crate) fn with(kept: usize, doomed: usize) -> Self {
        let (host, mut state, actor) = engine_with_trash_tree();
        let doomed: Vec<String> = (0..doomed).map(doomed_id).collect();
        let projs = signed_with(&host, &actor, SIGNED_TRASH, &doomed);
        let mut others = projs.others.clone();
        for n in 0..kept {
            others[kept_id(n)] = not_found(&kept_id(n));
            save_in(
                &host,
                &mut state,
                CHILD,
                &format!("a-kept-{n:03}"),
                Some(&kept_id(n)),
            );
        }
        for (n, id) in doomed.iter().enumerate() {
            save_in(
                &host,
                &mut state,
                CHILD,
                &format!("b-doomed-{n:03}"),
                Some(id),
            );
        }
        let proof = RefCell::new(None);
        Self {
            host,
            state,
            projs,
            others,
            proof,
            shared_is_linked: false,
        }
    }

    fn run(&mut self, continuation: &Value) -> (Value, Vec<String>) {
        self.run_with(continuation, None, None)
    }

    /// A run in which the server refuses to change `forbidden`, or to show the folder
    /// `CHILD` if it is that, while the user does `meanwhile` on this device.
    pub(crate) fn run_with(
        &mut self,
        continuation: &Value,
        forbidden: Option<&str>,
        meanwhile: Option<&Meanwhile<'_>>,
    ) -> (Value, Vec<String>) {
        let (result, ops) = self.result_with(continuation, forbidden, meanwhile);
        assert_eq!(result["ok"], true, "emptyTrash failed: {result}");
        (result["data"].clone(), ops)
    }

    /// Deletes `folder` with `command` while `meanwhile` happens.
    pub(crate) fn delete_folder(
        &mut self,
        command: &str,
        folder: &str,
        meanwhile: Option<&Meanwhile<'_>>,
    ) -> (Value, Vec<String>) {
        let mut mock = serving(&self.projs, &self.proof);
        mock.meanwhile = meanwhile;
        let (host, state) = (&self.host, &mut self.state);
        let folder = json!({ "containerId": folder });
        let (result, ops) = run_purge(host, state, command, &folder, &mock);
        assert_eq!(result["ok"], true, "{command} failed: {result}");
        (result["data"].clone(), ops)
    }

    /// Like [`Self::run_with`], for a run that may fail.
    pub(crate) fn result_with(
        &mut self,
        continuation: &Value,
        forbidden: Option<&str>,
        meanwhile: Option<&Meanwhile<'_>>,
    ) -> (Value, Vec<String>) {
        let shared_proj = if self.shared_is_linked {
            &self.projs.shared_proj
        } else {
            &self.projs.shared_after
        };
        let refusal = json!({ "status": 403, "error": "Forbidden" });
        let unreadable = failing("containerId", CHILD, &refusal);
        let mock = PurgeMock {
            others: &self.others,
            shared_proj,
            folder_instead: (forbidden == Some(CHILD)).then_some((CHILD, &unreadable)),
            forbidden_contains: forbidden,
            meanwhile,
            ..serving(&self.projs, &self.proof)
        };
        let mut input = json!({ "trashContainerId": TRASH });
        if !continuation.is_null() {
            input["continuation"] = continuation.clone();
        }
        let start =
            call_ok(&self.host, &mut self.state, "emptyTrash", &input)["syncStatus"].clone();
        let (mut end, ops) = drive_purge_tape(&self.host, &mut self.state, start, &mock);
        let result = end["lastWorkflowResult"].clone();
        // The sync of what is not sent goes on by itself. Let its request end, as
        // the SDK does before the next run.
        for _ in 0..20 {
            let Some((request, ..)) = find_http_effect(&end) else {
                break;
            };
            end = deliver_http_json(&self.host, &mut self.state, request, 503, &json!({}));
        }
        (result, ops)
    }

    /// Goes on from `data` until a run leaves nothing, as a caller does.
    fn finish(&mut self, mut data: Value) -> Vec<(Value, Vec<String>)> {
        let mut runs = Vec::new();
        while data["notReachedCount"] != 0 {
            let before = data["notReachedCount"].as_u64().unwrap();
            let run = self.run(&data["continuation"]);
            data = run.0.clone();
            assert!(data["notReachedCount"].as_u64().unwrap() < before);
            runs.push(run);
        }
        assert_eq!(data["continuation"], Value::Null);
        runs
    }

    pub(crate) fn is_shown(&self, local_id: &str) -> bool {
        shown_folder(&self.host, local_id).is_some()
    }

    pub(crate) fn has_folder(&self, id: &str) -> bool {
        let mut storage = HostStoragePort::new(&self.host);
        get_container(&mut storage, id).unwrap().is_some()
    }
}

pub(crate) fn save_in(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    folder: &str,
    local_id: &str,
    document_id: Option<&str>,
) {
    let saved_sync = state.sync.take();
    let mut input = json!({ "localId": local_id, "containerId": folder, "organizationId": ORG_ID, "runtimePeerSeed": RUNTIME_SEED, "text": local_id });
    if let Some(id) = document_id {
        input["documentId"] = json!(id);
    }
    let _ = call_ok(host, state, "saveDocument", &input);
    state.sync = saved_sync;
    if let Some(id) = document_id {
        let mut storage = HostStoragePort::new(host);
        let at = "2026-04-07T00:00:00.000Z";
        replace_document_container_links(&mut storage, id, &[folder], at).unwrap();
    }
}

/// Moves a document out of `CHILD` on this device, without sending the move.
pub(crate) fn move_home(host: &NativeCallbackHost, state: &mut WasmEngineState, local_id: &str) {
    move_between(host, state, local_id, [CHILD, HOME]);
}

pub(crate) fn move_between(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    [from, to]: [&str; 2],
) {
    let saved_sync = state.sync.take();
    let input = json!({ "localId": local_id, "targetContainerId": to, "addContainerIds": [to], "removeContainerIds": [from] });
    let moved = call_ok(host, state, "relinkDocument", &input);
    assert_eq!(moved["changed"], true);
    state.sync = saved_sync;
}

fn total(runs: &[(Value, Vec<String>)], field: &str) -> u64 {
    let counts = runs.iter().map(|(data, _)| data[field].as_u64().unwrap());
    counts.sum()
}

#[test]
fn sixty_kept_documents_do_not_hold_up_the_ones_behind_them() {
    let mut trash = LargeTrash::with(60, 10);
    let mut runs = vec![trash.run(&Value::Null)];
    // Nothing is deleted in the first run, and still the next one goes on.
    assert_eq!(total(&runs, "purgedDocumentCount"), 0);
    runs.extend(trash.finish(runs[0].0.clone()));
    assert_eq!(total(&runs, "keptDocumentCount"), 60);
    assert_eq!(total(&runs, "purgedDocumentCount"), 11);
    assert_eq!(total(&runs, "unlinkedDocumentCount"), 1);
    assert!((0..60).all(|n| trash.is_shown(&format!("a-kept-{n:03}"))));
    assert!(!(0..10).any(|n| trash.is_shown(&format!("b-doomed-{n:03}"))));
    // The folder still holds what was kept.
    assert!(trash.has_folder(CHILD) && trash.has_folder(PARENT));
}

#[test]
fn a_document_that_the_user_may_no_longer_read_does_not_stop_the_rest() {
    let mut trash = LargeTrash::with(1, 1);
    trash.others[kept_id(0)] = forbidden(&kept_id(0));
    let (data, _) = trash.run(&Value::Null);
    assert_eq!(data["keptDocumentCount"], 1);
    assert_eq!(data["purgedDocumentCount"], 2);
    assert!(trash.is_shown("a-kept-000") && !trash.is_shown("b-doomed-000"));
}

#[test]
fn folders_that_one_run_cannot_reach_are_deleted_by_the_next() {
    let mut trash = LargeTrash::with(0, 0);
    for n in 100..160 {
        let id = format!("20000000-0000-4000-8000-000000000{n}");
        upsert_synced_ctr(
            &trash.host,
            &mut trash.state,
            &id,
            Some(TRASH),
            "Empty",
            None,
        );
    }
    let mut runs = vec![trash.run(&Value::Null)];
    assert!(runs[0].0["notReachedCount"].as_u64().unwrap() > 0);
    // What has to wait is not reported as kept.
    assert_eq!(runs[0].0["keptContainerIds"], json!([]));
    runs.extend(trash.finish(runs[0].0.clone()));
    let deleted = runs
        .iter()
        .map(|(data, _)| data["deletedContainerIds"].as_array().unwrap().len());
    assert_eq!(deleted.sum::<usize>(), 62);
    assert!(
        runs.iter()
            .all(|(data, _)| data["keptContainerIds"] == json!([]))
    );
    assert!(trash.has_folder(TRASH));
}

#[test]
fn what_is_moved_in_after_the_confirmation_is_not_deleted() {
    let mut trash = LargeTrash::with(30, 1);
    let (first, _) = trash.run(&Value::Null);
    let late_folder = "20000000-0000-4000-8000-0000000000b1";
    // Both would be reached before everything else that is left.
    save_in(
        &trash.host,
        &mut trash.state,
        CHILD,
        "0-late",
        Some(&doomed_id(900)),
    );
    upsert_synced_ctr(
        &trash.host,
        &mut trash.state,
        late_folder,
        Some(CHILD),
        "Late",
        None,
    );
    let runs = trash.finish(first);
    let late = [doomed_id(900), late_folder.to_owned()];
    let asked = runs.iter().flat_map(|(_, ops)| ops);
    assert!(
        !asked
            .into_iter()
            .any(|op| late.iter().any(|id| op.contains(id.as_str())))
    );
    assert!(trash.is_shown("0-late") && trash.has_folder(late_folder));
    assert!(!trash.is_shown("b-doomed-000"));
}

#[test]
fn what_this_device_takes_out_between_two_runs_is_kept() {
    let mut trash = LargeTrash::with(30, 2);
    let empty = "20000000-0000-4000-8000-0000000000b2";
    upsert_synced_ctr(
        &trash.host,
        &mut trash.state,
        HOME,
        Some(ROOT_ID),
        "Home",
        None,
    );
    upsert_synced_ctr(
        &trash.host,
        &mut trash.state,
        empty,
        Some(TRASH),
        "Empty",
        None,
    );
    save_in(&trash.host, &mut trash.state, CHILD, "c-unsent", None);
    let (first, _) = trash.run(&Value::Null);
    // The server still has all three in the Trash: none of the moves is sent.
    move_home(&trash.host, &mut trash.state, "b-doomed-000");
    move_home(&trash.host, &mut trash.state, "c-unsent");
    let not_to_be_asked = json!({ "status": 500, "error": "not to be asked" });
    trash.others[doomed_id(0)] = failing("documentId", &doomed_id(0), &not_to_be_asked);
    upsert_synced_ctr(
        &trash.host,
        &mut trash.state,
        empty,
        Some(HOME),
        "Empty",
        None,
    );
    let runs = trash.finish(first);
    let asked: Vec<_> = runs.iter().flat_map(|(_, ops)| ops).collect();
    let restored = [doomed_id(0), empty.to_owned()];
    assert!(
        !asked
            .iter()
            .any(|op| restored.iter().any(|id| op.contains(id.as_str())))
    );
    assert!(trash.is_shown("b-doomed-000") && trash.is_shown("c-unsent"));
    assert!(trash.has_folder(empty));
    assert!(!trash.is_shown("b-doomed-001"));
}

#[test]
fn a_folder_that_this_device_restores_between_two_runs_keeps_its_documents() {
    let mut trash = LargeTrash::with(30, 2);
    // No unlink either: this document would survive it, but not in this folder.
    trash.shared_is_linked = true;
    upsert_synced_ctr(
        &trash.host,
        &mut trash.state,
        HOME,
        Some(ROOT_ID),
        "Home",
        None,
    );
    let (first, _) = trash.run(&Value::Null);
    upsert_synced_ctr(
        &trash.host,
        &mut trash.state,
        PARENT,
        Some(HOME),
        "Parent",
        None,
    );
    let runs = trash.finish(first);
    assert!(runs.iter().all(|(_, ops)| ops.is_empty()));
    assert_eq!(total(&runs, "purgedDocumentCount"), 0);
    assert!(trash.is_shown("b-doomed-000") && trash.is_shown("l-only"));
    assert!(trash.has_folder(PARENT) && trash.has_folder(CHILD));
}

#[test]
fn a_deletion_that_stops_between_two_runs_leaves_the_rest_for_a_new_one() {
    let mut trash = LargeTrash::with(0, 0);
    for n in 0..40 {
        save_in(
            &trash.host,
            &mut trash.state,
            CHILD,
            &format!("a-gone-{n:03}"),
            Some(&kept_id(n)),
        );
        trash.others[kept_id(n)] = not_found(&kept_id(n));
    }
    let (first, _) = trash.run(&Value::Null);
    assert!(first["notReachedCount"].as_u64().unwrap() > 0);
    // The app was closed here, so nobody has the continuation any more.
    assert!(trash.is_shown("l-only") && trash.has_folder(CHILD));
    let (again, _) = trash.run(&Value::Null);
    let runs = trash.finish(again);
    assert_eq!(total(&runs, "purgedDocumentCount"), 1);
    assert!(!trash.is_shown("l-only"));
}

#[test]
fn a_document_sent_between_two_runs_is_deleted_on_the_server_too() {
    let mut trash = LargeTrash::with(40, 1);
    purge_local_document_rows(&mut HostStoragePort::new(&trash.host), "b-doomed-000").unwrap();
    save_in(&trash.host, &mut trash.state, CHILD, "b-doomed-000", None);
    let (first, _) = trash.run(&Value::Null);
    purge_local_document_rows(&mut HostStoragePort::new(&trash.host), "b-doomed-000").unwrap();
    save_in(
        &trash.host,
        &mut trash.state,
        CHILD,
        "b-doomed-000",
        Some(&doomed_id(0)),
    );
    let runs = trash.finish(first);
    let purge = format!("PURGE:https://api.example/documents/{}/purge", doomed_id(0));
    assert!(runs.iter().any(|(_, ops)| ops.contains(&purge)));
    assert!(!trash.is_shown("b-doomed-000"));
}

#[test]
fn what_is_gone_before_its_run_is_neither_asked_for_nor_kept() {
    let mut trash = LargeTrash::with(30, 1);
    let (first, _) = trash.run(&Value::Null);
    purge_local_document_rows(&mut HostStoragePort::new(&trash.host), "b-doomed-000").unwrap();
    // The server would not answer for it.
    let _ = trash.others.as_object_mut().unwrap().remove(&doomed_id(0));
    let mut runs = vec![(first.clone(), Vec::new())];
    runs.extend(trash.finish(first));
    assert_eq!(total(&runs, "keptDocumentCount"), 30);
    assert_eq!(total(&runs, "purgedDocumentCount"), 1);
}

#[test]
fn a_continuation_is_only_good_for_the_deletion_it_came_from() {
    let mut trash = LargeTrash::with(30, 0);
    let (first, _) = trash.run(&Value::Null);
    let continuation = &first["continuation"];
    let altered = |changes: Value| {
        let mut text: Value = serde_json::from_str(continuation.as_str().unwrap()).unwrap();
        for (field, value) in changes.as_object().unwrap() {
            text[field] = value.clone();
        }
        text.to_string()
    };
    let folder_without_name = json!({ "rootId": PARENT, "keepRoot": false, "parentId": "" });
    let folder_without_parent = json!({ "rootId": PARENT, "keepRoot": false, "parentId": null });
    for (command, input) in [
        (
            "purgeContainer",
            json!({ "containerId": TRASH, "continuation": continuation }),
        ),
        (
            "emptyTrash",
            json!({ "trashContainerId": PARENT, "continuation": continuation }),
        ),
        (
            "emptyTrash",
            json!({ "trashContainerId": TRASH, "continuation": "{}" }),
        ),
        (
            "emptyTrash",
            json!({ "trashContainerId": TRASH, "continuation": altered(json!({ "trashId": null })) }),
        ),
        (
            "emptyTrash",
            json!({ "trashContainerId": TRASH, "continuation": altered(json!({ "folders": [TRASH] })) }),
        ),
        (
            "purgeContainer",
            json!({ "containerId": PARENT, "continuation": altered(folder_without_parent) }),
        ),
        (
            "purgeContainer",
            json!({ "containerId": PARENT, "continuation": altered(folder_without_name) }),
        ),
        (
            "emptyTrash",
            json!({ "trashContainerId": TRASH, "continuation": altered(json!({ "folders": [""] })) }),
        ),
    ] {
        let refused = call_cmd(&trash.host, &mut trash.state, command, &input);
        assert_eq!(refused["code"], "invalid_input", "{command}: {refused}");
    }
}
