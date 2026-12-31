//! End-to-end tests for remote tape-driven `emptyTrash` and `purgeContainer`:
//! verifies shared-document unlink, exclusive-document purge, leaf-first
//! `POST /containers/{id}/delete`, local DB + tombstone cleanup, queued lane drop,
//! and `primary_doc_cache` invalidation.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

#[path = "tests_remote_purge_accepted.rs"]
mod accepted;
#[path = "tests_remote_purge_folders.rs"]
pub(crate) mod folders;

use std::cell::RefCell;

use accepted::{read_served, served_after_unlink};
use folders::SignedFolders;
use serde_json::{Value, json};
use tearleads_client::repos::{
    checkpoints::{AccessManifestCheckpoint, advance_access_manifest_checkpoint},
    containers::{get_container, get_container_tombstone},
    documents::{get_document_projection, replace_document_container_links},
};
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;
use tearleads_proto::engine::v1 as pb;

use crate::containers::{
    tests_remote_purge_fixtures::build_trash_purge_projections,
    tests_remote_purge_placement::serving,
};
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::session_state::{PrimaryDocCacheLookup, WasmEngineState};
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::call_ok;
use crate::test_host::{
    NativeCallbackHost, PurgeRpc, assert_proto_err_tag, delete_container_proto,
    deliver_http_json_proto, find_send_http_effect, last_remote_workflow_result,
    parse_workflow_data_json, start_purge_rpc_proto, sync_step_proto,
};

fn decode_send_http_body(req: &pb::SendHttpEffect) -> Value {
    req.body
        .as_deref()
        .map_or(Value::Null, |bytes| serde_json::from_slice(bytes).unwrap())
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

fn answer_delete_folder(
    mock: &PurgeMock<'_>,
    host: &NativeCallbackHost,
    url: &str,
    folder: &str,
    req: &pb::SendHttpEffect,
) -> (u32, Value) {
    mock.folders
        .expect_deletion(host, folder, &decode_send_http_body(req));
    if mock.fail_delete_contains.is_some_and(|s| url.contains(s)) {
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
    }
}

pub(crate) fn drive_purge_tape(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mut cur: pb::SyncStatus,
    mock: &PurgeMock<'_>,
) -> (pb::SyncStatus, Vec<String>) {
    let mut mutating_order = Vec::new();
    let mut unlink_count = 0usize;
    // An unlink that the server accepts changes what it answers from then on.
    let mut shared_proj = mock.shared_proj.clone();
    for _ in 0..80 {
        if cur.last_workflow_result.is_some() {
            break;
        }
        let Some(req) = find_send_http_effect(&cur).cloned() else {
            break;
        };
        let (req_id, method, url) = (req.request_id, req.method(), req.url.clone());
        if let Some(edit) = mock.meanwhile {
            edit(host, state, &url);
        }
        if method == pb::SyncHttpMethod::Post && url.contains("/documents/writer-projections/query")
        {
            let body = decode_send_http_body(&req);
            let proj = if let Some((_, other)) = other_in(mock, &body.to_string()) {
                other
            } else if body.to_string().contains(mock.doc_shared) {
                &shared_proj
            } else {
                mock.only_proj
            };
            cur = deliver_http_json_proto(host, state, req_id, 200, proj);
        } else if method == pb::SyncHttpMethod::Post
            && url.contains("/containers/writer-projections/query")
        {
            let asked = decode_send_http_body(&req)["containerIds"].take();
            let asked: Vec<String> = serde_json::from_value(asked).unwrap();
            if asked.iter().any(|id| id == TRASH) {
                mutating_order.push("READ:trash".to_owned());
            }
            let answer = mock.folders.answer(host, &asked, mock.folder_instead);
            cur = deliver_http_json_proto(host, state, req_id, 200, &answer);
        } else if method == pb::SyncHttpMethod::Get && url.contains("/attachments") {
            cur = deliver_http_json_proto(host, state, req_id, 200, &json!({ "attachments": [] }));
        } else if method == pb::SyncHttpMethod::Post && url.contains("/unlink") {
            mutating_order.push(format!("UNLINK:{url}"));
            unlink_count += 1;
            if unlink_count >= 2
                && let Some((status, body)) = mock.fail_second_unlink
            {
                cur = deliver_http_json_proto(host, state, req_id, status.into(), body);
                continue;
            }
            let refused = mock.forbidden_contains.is_some_and(|s| url.contains(s));
            if !refused && url.contains(mock.doc_shared) {
                let request = decode_send_http_body(&req);
                shared_proj = served_after_unlink(&shared_proj, mock.doc_shared, &request);
            }
            let status = if refused { 403 } else { 200 };
            cur = deliver_http_json_proto(host, state, req_id, status, &json!({ "ok": !refused }));
        } else if method == pb::SyncHttpMethod::Post && url.contains("/purge") {
            mutating_order.push(format!("PURGE:{url}"));
            if let Some((status, body)) = mock.fail_purge {
                cur = deliver_http_json_proto(host, state, req_id, status.into(), body);
                continue;
            }
            let req_body = decode_send_http_body(&req);
            let (document_id, proj) =
                other_in(mock, &url).unwrap_or((mock.doc_only, mock.only_proj));
            let proof = purge_proof(proj, document_id, &req_body);
            cur = deliver_http_json_proto(host, state, req_id, 200, &proof);
            if document_id == mock.doc_only {
                let _ = mock.proof.replace(Some(proof));
            }
        } else if method == pb::SyncHttpMethod::Get && url.contains("/purge") {
            cur = match mock.proof.borrow().as_ref() {
                Some(proof) => deliver_http_json_proto(host, state, req_id, 200, proof),
                None => deliver_http_json_proto(
                    host,
                    state,
                    req_id,
                    404,
                    &json!({ "code": "document_not_found", "error": "no proof" }),
                ),
            };
        } else if let Some(folder) = url.strip_suffix("/delete") {
            let folder = folder.rsplit('/').next().unwrap();
            mutating_order.push(format!("DELETE:{url}"));
            let (st, resp) = answer_delete_folder(mock, host, &url, folder, &req);
            cur = deliver_http_json_proto(host, state, req_id, st, &resp);
        } else {
            panic!("unexpected HTTP step: {method:?} {url}\nops={mutating_order:?}\ncur={cur:?}");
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
    let non_empty_del = delete_container_proto(&host, &mut state, parent_f, None).unwrap_err();
    assert_proto_err_tag(
        &non_empty_del,
        tearleads_proto::v1::ErrorCode::InvalidArgument,
        "invalid_input",
    );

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
    let start1 = start_purge_rpc_proto(&host, &mut state, &PurgeRpc::empty_trash(trash_id));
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
    assert!(!last_remote_workflow_result(&fail_end).ok);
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
    for is_purge in [true, false] {
        assert_deletes_an_empty_folder(&host, &mut state, is_purge, &retry_mock);
    }
}

fn assert_retry_empty_trash_converges(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    retry_mock: &PurgeMock<'_>,
    [trash_id, keep_f, parent_f, child_f]: [&str; 4],
) {
    let start2 = start_purge_rpc_proto(host, state, &PurgeRpc::empty_trash(trash_id));
    let (cur, retry_ops) = drive_purge_tape(host, state, start2, retry_mock);
    let wf = last_remote_workflow_result(&cur);
    assert!(wf.ok, "retry workflow failed: {wf:?}");
    let data = parse_workflow_data_json(wf);
    assert_eq!(data["purgedDocumentCount"], 1);
    assert_eq!(data["unlinkedDocumentCount"], 1);
    assert_eq!(data["deletedContainerIds"], json!([child_f, parent_f]));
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
    assert!(find_send_http_effect(&sync_step_proto(host, state)).is_none());
}

fn assert_deletes_an_empty_folder(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    is_purge: bool,
    mock: &PurgeMock<'_>,
) {
    let purge_f = "20000000-0000-4000-8000-000000000054";
    upsert_synced_ctr(host, state, purge_f, Some(ROOT_ID), "PurgeMe", None);
    let rpc = if is_purge {
        PurgeRpc::purge_container(purge_f)
    } else {
        PurgeRpc::delete_container(purge_f)
    };
    let p_start = start_purge_rpc_proto(host, state, &rpc);
    let (p_end, p_ops) = drive_purge_tape(host, state, p_start, mock);
    assert!(last_remote_workflow_result(&p_end).ok, "{rpc:?}: {p_end:?}");
    let deletion = format!("DELETE:https://api.example/containers/{purge_f}/delete");
    assert_eq!(p_ops, [deletion], "{rpc:?}");
    let mut storage = HostStoragePort::new(host);
    assert!(get_container(&mut storage, purge_f).unwrap().is_none());
    let tombstone = get_container_tombstone(&mut storage, purge_f).unwrap();
    assert!(tombstone.is_some(), "{rpc:?}");
}
