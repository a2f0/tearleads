//! End-to-end tests for remote tape-driven `emptyTrash` and `purgeContainer`:
//! verifies shared-document unlink, exclusive-document purge, leaf-first
//! `POST /containers/{id}/delete`, local DB + tombstone cleanup, queued lane drop,
//! and `primary_doc_cache` invalidation.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::containers::{get_container, get_container_tombstone};
use tearleads_client::repos::documents::{
    get_document_projection, replace_document_container_links,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;

use crate::containers::tests_remote_purge_fixtures::build_trash_purge_projections;
use crate::containers::tests_remote_purge_placement::serving;
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::session_state::{PrimaryDocCacheLookup, WasmEngineState};
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    call_cmd, call_ok, deliver_http_json, find_http_effect,
};
use crate::test_host::NativeCallbackHost;

#[path = "tests_remote_purge_accepted.rs"]
mod accepted;
#[path = "tests_remote_purge_folders.rs"]
pub(crate) mod folders;

use accepted::{read_served, served_after_unlink};
use folders::SignedFolders;

fn decode_send_http_body(status: &Value) -> Value {
    let Some(b64) = status["effects"].as_array().and_then(|arr| {
        arr.iter()
            .find(|e| e["type"] == "sendHttp")
            .and_then(|e| e["bodyBase64"].as_str())
    }) else {
        return Value::Null;
    };
    let bytes = decode_canonical_base64(b64).unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

pub(crate) const TRASH: &str = "20000000-0000-4000-8000-000000000050";
pub(crate) const PARENT: &str = "20000000-0000-4000-8000-000000000051";
pub(crate) const CHILD: &str = "20000000-0000-4000-8000-000000000052";
pub(crate) const KEEP: &str = "20000000-0000-4000-8000-000000000053";
pub(crate) const SHARED: &str = "30000000-0000-4000-8000-000000000051";
pub(crate) const ONLY: &str = "30000000-0000-4000-8000-000000000052";

#[derive(Clone, Copy)]
pub(crate) struct PurgeMock<'a> {
    /// The proof that the API keeps of a purge it has accepted.
    pub(crate) proof: &'a RefCell<Option<Value>>,
    pub(crate) doc_shared: &'a str,
    pub(crate) doc_only: &'a str,
    pub(crate) shared_proj: &'a Value,
    pub(crate) only_proj: &'a Value,
    pub(crate) folders: &'a SignedFolders,
    /// The answer for one folder, by id, instead of what is signed.
    pub(crate) folder_instead: Option<(&'a str, &'a Value)>,
    pub(crate) fail_delete_contains: Option<&'a str>,
    pub(crate) gone_delete_contains: Option<&'a str>,
    /// The answers for further documents, by id.
    pub(crate) others: &'a Value,
    /// Answers unlinks and deletions with this id in the address with 403.
    pub(crate) forbidden_contains: Option<&'a str>,
    /// Answers the second and later unlinks with `(status, body)` instead of 200.
    pub(crate) fail_second_unlink: Option<(u16, &'a Value)>,
    /// Answers purge requests with `(status, body)` instead of 200.
    pub(crate) fail_purge: Option<(u16, &'a Value)>,
    /// What the user does on this device while the server answers at this address.
    pub(crate) meanwhile: Option<&'a Meanwhile<'a>>,
}

pub(crate) type Meanwhile<'a> = dyn Fn(&NativeCallbackHost, &mut WasmEngineState, &str) + 'a;

fn other_in<'a>(mock: &PurgeMock<'a>, text: &str) -> Option<(&'a str, &'a Value)> {
    let mut others = mock.others.as_object()?.iter();
    others.find_map(|(id, answer)| text.contains(id).then_some((id.as_str(), answer)))
}

/// The API's proof that it has purged `document_id`, whose signed state `proj` answers
/// for, as `request` asked.
pub(crate) fn purge_proof(proj: &Value, document_id: &str, request: &Value) -> Value {
    let dec = read_served(proj, document_id);
    let folder = &request["body"]["containerId"];
    let paths = dec["authorizingContainerPaths"].as_array().unwrap();
    let leads_there = |path: &&Value| {
        let leaf = path.as_array().and_then(|path| path.last());
        leaf.is_some_and(|leaf| leaf["state"]["containerId"] == *folder)
    };
    json!({
        "documentId": document_id, "purgedAt": "2026-04-07T00:05:00.000Z",
        "purgeEvent": { "event": request["event"], "body": request["body"] },
        "authorizingContainerPath":
            paths.iter().map(|path| &path["path"]).find(leads_there).unwrap(),
        "documentManifest": dec["documentManifest"],
    })
}

pub(crate) fn drive_purge_tape(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mut cur: Value,
    mock: &PurgeMock<'_>,
) -> (Value, Vec<String>) {
    let mut mutating_order = Vec::new();
    let mut unlink_count = 0usize;
    // An unlink that the server accepts changes what it answers from then on.
    let mut shared_proj = mock.shared_proj.clone();
    for _ in 0..80 {
        if !cur["lastWorkflowResult"].is_null() {
            break;
        }
        let Some((req_id, method, url, _)) = find_http_effect(&cur) else {
            break;
        };
        if let Some(edit) = mock.meanwhile {
            edit(host, state, &url);
        }
        if method == "POST" && url.contains("/documents/writer-projections/query") {
            let body = decode_send_http_body(&cur);
            let proj = if let Some((_, other)) = other_in(mock, &body.to_string()) {
                other
            } else if body.to_string().contains(mock.doc_shared) {
                &shared_proj
            } else {
                mock.only_proj
            };
            cur = deliver_http_json(host, state, req_id, 200, proj);
        } else if method == "POST" && url.contains("/containers/writer-projections/query") {
            let asked = decode_send_http_body(&cur)["containerIds"].take();
            let asked: Vec<String> = serde_json::from_value(asked).unwrap();
            if asked.iter().any(|id| id == TRASH) {
                mutating_order.push("READ:trash".to_owned());
            }
            let answer = mock.folders.answer(host, &asked, mock.folder_instead);
            cur = deliver_http_json(host, state, req_id, 200, &answer);
        } else if method == "GET" && url.contains("/attachments") {
            cur = deliver_http_json(host, state, req_id, 200, &json!({ "attachments": [] }));
        } else if method == "POST" && url.contains("/unlink") {
            mutating_order.push(format!("UNLINK:{url}"));
            unlink_count += 1;
            if unlink_count >= 2
                && let Some((status, body)) = mock.fail_second_unlink
            {
                cur = deliver_http_json(host, state, req_id, status, body);
                continue;
            }
            let refused = mock.forbidden_contains.is_some_and(|s| url.contains(s));
            if !refused && url.contains(mock.doc_shared) {
                let request = decode_send_http_body(&cur);
                shared_proj = served_after_unlink(&shared_proj, mock.doc_shared, &request);
            }
            let status = if refused { 403 } else { 200 };
            cur = deliver_http_json(host, state, req_id, status, &json!({ "ok": !refused }));
        } else if method == "POST" && url.contains("/purge") {
            mutating_order.push(format!("PURGE:{url}"));
            if let Some((status, body)) = mock.fail_purge {
                cur = deliver_http_json(host, state, req_id, status, body);
                continue;
            }
            let req_body = decode_send_http_body(&cur);
            let (document_id, proj) =
                other_in(mock, &url).unwrap_or((mock.doc_only, mock.only_proj));
            let proof = purge_proof(proj, document_id, &req_body);
            cur = deliver_http_json(host, state, req_id, 200, &proof);
            if document_id == mock.doc_only {
                let _ = mock.proof.replace(Some(proof));
            }
        } else if method == "GET" && url.contains("/purge") {
            cur = match mock.proof.borrow().as_ref() {
                Some(proof) => deliver_http_json(host, state, req_id, 200, proof),
                None => deliver_http_json(
                    host,
                    state,
                    req_id,
                    404,
                    &json!({ "code": "document_not_found", "error": "no proof" }),
                ),
            };
        } else if let Some(folder) = url.strip_suffix("/delete") {
            let folder = folder.rsplit('/').next().unwrap();
            let request = decode_send_http_body(&cur);
            mock.folders.expect_deletion(host, folder, &request);
            mutating_order.push(format!("DELETE:{url}"));
            let (st, resp) = if mock.fail_delete_contains.is_some_and(|s| url.contains(s)) {
                (500, json!({ "error": "crash" }))
            } else if mock.forbidden_contains.is_some_and(|s| url.contains(s)) {
                (403, json!({ "error": "Forbidden" }))
            } else if mock.gone_delete_contains.is_some_and(|s| url.contains(s)) {
                (
                    404,
                    json!({ "code": "container_not_found", "error": "already deleted" }),
                )
            } else {
                (200, json!({ "deletedAt": "2026-04-07T00:05:01.000Z" }))
            };
            cur = deliver_http_json(host, state, req_id, st, &resp);
        } else {
            panic!("unexpected HTTP step: {method} {url}\nops={mutating_order:?}\ncur={cur}");
        }
    }
    (cur, mutating_order)
}

/// Pins `path`'s container heads in SQLite so purge proof verification has a
/// verified local folder anchor (as any synced device does).
pub(crate) fn pin_container_path(host: &NativeCallbackHost, path: &[Value]) {
    let mut storage = HostStoragePort::new(host);
    for head in path {
        let pin = AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: head["state"]["containerId"].as_str().unwrap().to_owned(),
            epoch: head["state"]["epoch"].as_i64().unwrap(),
            manifest_hash: head["manifestHash"].as_str().unwrap().to_owned(),
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
        };
        let _ = advance_access_manifest_checkpoint(&mut storage, &pin).unwrap();
    }
}

pub(crate) fn setup_trash_tree(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    ids: [&str; 6],
) {
    let [trash_id, keep_f, parent_f, child_f, doc_shared, doc_only] = ids;
    let trash_slot = derive_organization_trash_system_slot(ORG_ID);
    upsert_synced_ctr(host, state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(
        host,
        state,
        trash_id,
        Some(ROOT_ID),
        "Trash",
        Some(&trash_slot),
    );
    upsert_synced_ctr(host, state, keep_f, Some(ROOT_ID), "Keep", None);
    upsert_synced_ctr(host, state, parent_f, Some(trash_id), "Parent", None);
    upsert_synced_ctr(host, state, child_f, Some(parent_f), "Child", None);
    let saved_sync = state.sync.take();
    for (lid, did) in [("l-only", doc_only), ("l-shared", doc_shared)] {
        let _ = call_ok(
            host,
            state,
            "saveDocument",
            &json!({ "localId": lid, "documentId": did, "containerId": child_f, "organizationId": ORG_ID, "runtimePeerSeed": RUNTIME_SEED, "text": lid }),
        );
    }
    state.sync = saved_sync;
    let mut storage = HostStoragePort::new(host);
    for (did, links) in [
        (doc_shared, vec![child_f, keep_f]),
        (doc_only, vec![child_f]),
    ] {
        replace_document_container_links(&mut storage, did, &links, "2026-04-07T00:00:00.000Z")
            .unwrap();
    }
    state.primary_doc_cache.insert(
        child_f.to_owned(),
        "stale".to_owned(),
        Some(doc_only.to_owned()),
    );
}

#[test]
fn remote_empty_trash_and_purge_unlink_purge_delete_leaf_first_and_clear_cache_lanes() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let [trash_id, parent_f, child_f, keep_f] = [TRASH, PARENT, CHILD, KEEP];
    let [doc_shared, doc_only] = [SHARED, ONLY];
    setup_trash_tree(
        &host,
        &mut state,
        [trash_id, keep_f, parent_f, child_f, doc_shared, doc_only],
    );

    // Remote deleteContainer on a non-empty synced folder must refuse locally before HTTP.
    let non_empty_del = call_cmd(
        &host,
        &mut state,
        "deleteContainer",
        &json!({ "containerId": parent_f }),
    );
    assert_eq!(non_empty_del["ok"], false);
    assert_eq!(non_empty_del["code"], "invalid_input");

    let projs = build_trash_purge_projections(
        &host,
        ORG_ID,
        [ROOT_ID, trash_id, parent_f, child_f, keep_f],
        (doc_shared, doc_only, &[]),
        (Some(&derive_organization_trash_system_slot(ORG_ID)), false),
        &actor,
    );
    let proof = RefCell::new(None);
    // Run 1: fails partway with 500 on DELETE parent_f after UNLINK/PURGE/DELETE child_f succeeded.
    let start1 = call_ok(
        &host,
        &mut state,
        "emptyTrash",
        &json!({ "trashContainerId": trash_id }),
    )["syncStatus"]
        .clone();
    let (fail_end, run1_ops) = drive_purge_tape(
        &host,
        &mut state,
        start1,
        &PurgeMock {
            shared_proj: &projs.shared_proj,
            fail_delete_contains: Some(parent_f),
            ..serving(&projs, &proof)
        },
    );
    assert_eq!(fail_end["lastWorkflowResult"]["ok"], false);
    let pos1 = |p: &str, id: &str| {
        run1_ops
            .iter()
            .position(|s| s.starts_with(p) && s.contains(id))
    };
    assert!(pos1("DELETE:", child_f).unwrap() < pos1("DELETE:", parent_f).unwrap());
    assert!(pos1("UNLINK:", doc_shared).is_some() && pos1("PURGE:", doc_only).is_some());

    // Run 2 (retry): server reflects Run 1's committed mutations (shared doc already unlinked,
    // doc_only returns 404 document_purged, child_f returns 404 container_not_found, parent_f 200).
    let gone_only = json!({
        "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
        "results": [{
            "documentId": doc_only,
            "failure": { "status": 404, "code": "document_purged", "error": "already purged" },
        }],
    });
    let retry_mock = PurgeMock {
        only_proj: &gone_only,
        gone_delete_contains: Some(child_f),
        ..serving(&projs, &proof)
    };
    pin_container_path(&host, &projs.child_path);
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestCrawl",
        &json!({ "containerId": child_f }),
    );
    assert_retry_empty_trash_converges(
        &host,
        &mut state,
        &retry_mock,
        [trash_id, keep_f, parent_f, child_f],
    );
    for command in ["purgeContainer", "deleteContainer"] {
        assert_deletes_an_empty_folder(&host, &mut state, command, &retry_mock);
    }
}

fn assert_retry_empty_trash_converges(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    retry_mock: &PurgeMock<'_>,
    [trash_id, keep_f, parent_f, child_f]: [&str; 4],
) {
    let start2 = call_ok(
        host,
        state,
        "emptyTrash",
        &json!({ "trashContainerId": trash_id }),
    )["syncStatus"]
        .clone();
    let (cur, retry_ops) = drive_purge_tape(host, state, start2, retry_mock);
    let wf = &cur["lastWorkflowResult"];
    assert_eq!(wf["ok"], true, "retry workflow failed: {wf}");
    assert_eq!(wf["data"]["purgedDocumentCount"], 1);
    assert_eq!(wf["data"]["unlinkedDocumentCount"], 1);
    assert_eq!(
        wf["data"]["deletedContainerIds"],
        json!([child_f, parent_f])
    );
    assert!(!retry_ops.iter().any(|s| s.starts_with("UNLINK:")));
    assert!(matches!(
        state.primary_doc_cache.get(child_f, "stale"),
        PrimaryDocCacheLookup::Miss
    ));
    let mut storage = HostStoragePort::new(host);
    assert!(get_container(&mut storage, trash_id).unwrap().is_some());
    let shared_ctr = get_document_projection(&mut storage, "l-shared")
        .unwrap()
        .unwrap()
        .container_id;
    assert_eq!(shared_ctr.as_deref(), Some(keep_f));
    for id in [child_f, parent_f] {
        assert!(get_container(&mut storage, id).unwrap().is_none());
        assert!(get_container_tombstone(&mut storage, id).unwrap().is_some());
    }
    assert!(find_http_effect(&call_ok(host, state, "syncStep", &json!({}))).is_none());
}

fn assert_deletes_an_empty_folder(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    command: &str,
    mock: &PurgeMock<'_>,
) {
    let purge_f = "20000000-0000-4000-8000-000000000054";
    upsert_synced_ctr(host, state, purge_f, Some(ROOT_ID), "PurgeMe", None);
    let input = json!({ "containerId": purge_f });
    let p_start = call_ok(host, state, command, &input)["syncStatus"].clone();
    let (p_end, p_ops) = drive_purge_tape(host, state, p_start, mock);
    assert_eq!(
        p_end["lastWorkflowResult"]["ok"], true,
        "{command}: {p_end}"
    );
    let deletion = format!("DELETE:https://api.example/containers/{purge_f}/delete");
    assert_eq!(p_ops, [deletion], "{command}");
    let mut storage = HostStoragePort::new(host);
    assert!(get_container(&mut storage, purge_f).unwrap().is_none());
    let tombstone = get_container_tombstone(&mut storage, purge_f).unwrap();
    assert!(tombstone.is_some(), "{command}");
}
