//! A document in two selected folders, while this device changes where it is.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::repos::documents::{
    list_document_container_links, replace_document_container_links,
};
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;
use tearleads_engine::sync::crypto_dek::derive_document_content_key_commitment;
use tearleads_engine::sync::crypto_dek_wrap::{
    DocumentContentKeyTargetEnvelopeWire, DocumentDekWrapTarget,
    compute_document_content_key_target_hash, sign_document_content_key_bundle,
    wrap_document_dek_for_container,
};
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, purge_local_document_rows,
    sign_access_event,
};
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;

use crate::containers::tests_remote_purge::{
    CHILD, KEEP, Meanwhile, ONLY, PARENT, PurgeMock, SHARED, TRASH,
};
use crate::containers::tests_remote_purge_fixtures::build_trash_purge_projections;
use crate::containers::tests_remote_purge_meanwhile::add_home;
use crate::containers::tests_remote_purge_placement::{
    HOME, engine_with_trash_tree, run_purge, serving, shown_folder,
};
use crate::containers::tests_remote_purge_unsent::move_folder_here;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::ORG_ID;
use crate::sync::tests_live_sync_fixtures::{ContainerFixture, LiveActor, call_ok};
use crate::test_host::NativeCallbackHost;

/// Empties a Trash with `SHARED` in two of its folders, `CHILD` and `KEEP`, while
/// the user does `edit` when the server is asked at `path`.
fn empty_two_folders(
    path: &str,
    edit: impl Fn(&NativeCallbackHost, &mut WasmEngineState),
) -> (NativeCallbackHost, Value, Vec<String>) {
    empty_two_folders_after(|_| {}, path, edit)
}

fn empty_two_folders_after(
    prepare: impl FnOnce(&NativeCallbackHost),
    path: &str,
    edit: impl Fn(&NativeCallbackHost, &mut WasmEngineState),
) -> (NativeCallbackHost, Value, Vec<String>) {
    let (host, mut state, actor) = engine_with_trash_tree();
    prepare(&host);
    add_home(&host, &mut state);
    upsert_synced_ctr(&host, &mut state, KEEP, Some(TRASH), "Keep", None);
    let slot = derive_organization_trash_system_slot(ORG_ID);
    let folders = [ROOT_ID, TRASH, PARENT, CHILD, KEEP];
    let documents = (SHARED, ONLY, &[][..]);
    let signed = (Some(slot.as_str()), true);
    let projs = build_trash_purge_projections(&host, ORG_ID, folders, documents, signed, &actor);
    let proof = RefCell::new(None);
    let edit: &Meanwhile<'_> = &|host, state, url| {
        if url.contains(path) {
            edit(host, state);
        }
    };
    let mock = PurgeMock {
        shared_proj: &projs.shared_proj,
        meanwhile: Some(edit),
        ..serving(&projs, &proof)
    };
    let (result, ops) = run_purge(
        &host,
        &mut state,
        &crate::test_host::PurgeRpc::empty_trash(TRASH),
        &mock,
    );
    assert!(result.ok, "emptyTrash failed: {result:?}");
    let asked = ops.into_iter().filter(|op| op.contains(SHARED));
    (
        host,
        crate::test_host::parse_workflow_data_json(&result),
        asked.collect(),
    )
}

#[test]
fn a_document_in_two_selected_folders_stays_in_the_one_restored_during_its_unlink() {
    let (host, data, asked) = empty_two_folders("/unlink", |host, state| {
        move_folder_here(host, state, PARENT, HOME);
    });
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(data["unlinkedDocumentCount"], 1);
    assert_eq!(shown_folder(&host, "l-shared").as_deref(), Some(CHILD));
}

#[test]
fn a_document_is_not_taken_out_of_a_folder_restored_before_the_unlink_is_sent() {
    // It would be taken out of KEEP first, and then purged from CHILD.
    let read = "/containers/writer-projections/query";
    let (host, data, asked) = empty_two_folders(read, |host, state| {
        move_folder_here(host, state, KEEP, HOME);
    });
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(data["unlinkedDocumentCount"], 1);
    assert_eq!(shown_folder(&host, "l-shared").as_deref(), Some(KEEP));
    assert_eq!(data["deletedContainerIds"], json!([CHILD, PARENT]));
}

#[test]
fn a_first_document_that_a_slow_run_cannot_finish_does_not_stop_the_deletion() {
    // The unlink is not sent after all, and by then the run has no time left.
    let only_shared = |host: &NativeCallbackHost| {
        purge_local_document_rows(&mut HostStoragePort::new(host), "l-only").unwrap();
    };
    let read = "/containers/writer-projections/query";
    let (host, data, asked) = empty_two_folders_after(only_shared, read, |host, state| {
        move_folder_here(host, state, KEEP, HOME);
        host.advance_ms(16_000);
    });
    assert!(asked.is_empty(), "{asked:?}");
    assert!(shown_folder(&host, "l-shared").is_some());
    // The next run starts with something else, so the caller goes on.
    let left: Value = serde_json::from_str(data["continuation"].as_str().unwrap()).unwrap();
    assert_eq!(left["documents"], json!([]), "{data}");
    assert_eq!(data["keptDocumentCount"], 1);
}

#[test]
fn a_document_that_the_user_puts_elsewhere_during_its_unlink_is_not_purged() {
    // Out of CHILD, the last folder that it would be purged from, or besides it.
    for (left, shown) in [(&[CHILD][..], vec![HOME]), (&[][..], vec![CHILD, HOME])] {
        let (host, data, asked) = empty_two_folders("/unlink", |host, state| {
            let saved_sync = state.sync.take();
            let input = json!({
                "localId": "l-shared", "addContainerIds": [HOME], "removeContainerIds": left,
            });
            let _ = call_ok(host, state, "relinkDocument", &input);
            state.sync = saved_sync;
        });
        assert_eq!(asked.len(), 1, "{asked:?}");
        assert_eq!(data["keptDocumentCount"], 1);
        let mut links =
            list_document_container_links(&mut HostStoragePort::new(&host), SHARED).unwrap();
        links.sort();
        let mut shown = shown;
        shown.sort_unstable();
        assert_eq!(links, shown);
        // Not in a folder that the user has taken it out of.
        let folder = shown_folder(&host, "l-shared").unwrap();
        assert!(links.contains(&folder), "{folder} is not in {links:?}");
    }
}

#[test]
fn a_folder_restored_before_its_unlink_is_signed_keeps_its_local_link() {
    // The document stays in KEEP then, so it is taken out of CHILD instead.
    let read = "/containers/writer-projections/query";
    let (host, data, asked) = empty_two_folders(read, |host, state| {
        move_folder_here(host, state, KEEP, HOME);
        let saved_sync = state.sync.take();
        let input = json!({ "localId": "l-shared", "addContainerIds": [HOME] });
        let _ = call_ok(host, state, "relinkDocument", &input);
        state.sync = saved_sync;
    });
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(data["unlinkedDocumentCount"], 1);
    let links = list_document_container_links(&mut HostStoragePort::new(&host), SHARED).unwrap();
    assert_eq!(links.len(), 2, "{links:?}");
    for folder in [HOME, KEEP] {
        assert!(
            links.iter().any(|id| id == folder),
            "{folder} is not in {links:?}"
        );
    }
}

#[test]
fn a_document_left_only_in_the_folder_of_its_unlink_is_shown_where_it_stays() {
    // The user takes it out of KEEP, which the server has not heard of.
    let read = "/containers/writer-projections/query";
    let (host, data, asked) = empty_two_folders(read, |host, state| {
        move_folder_here(host, state, KEEP, HOME);
        let saved_sync = state.sync.take();
        let input = json!({ "localId": "l-shared", "removeContainerIds": [KEEP] });
        let _ = call_ok(host, state, "relinkDocument", &input);
        state.sync = saved_sync;
    });
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(data["unlinkedDocumentCount"], 1);
    assert_eq!(shown_folder(&host, "l-shared").as_deref(), Some(KEEP));
    let links = list_document_container_links(&mut HostStoragePort::new(&host), SHARED).unwrap();
    assert_eq!(links, [KEEP]);
    // It holds back no folder that it has left.
    assert_eq!(data["deletedContainerIds"], json!([CHILD, PARENT]));
}

#[test]
fn a_document_put_into_a_folder_restored_during_its_unlink_is_shown_there() {
    let (host, data, asked) = empty_two_folders("/unlink", |host, state| {
        move_folder_here(host, state, PARENT, HOME);
        let saved_sync = state.sync.take();
        let input = json!({
            "localId": "l-shared", "addContainerIds": [PARENT],
            "removeContainerIds": [CHILD, KEEP],
        });
        let _ = call_ok(host, state, "relinkDocument", &input);
        state.sync = saved_sync;
    });
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(data["purgedDocumentCount"], 1);
    let links = list_document_container_links(&mut HostStoragePort::new(&host), SHARED).unwrap();
    assert_eq!(links, [PARENT]);
    assert_eq!(shown_folder(&host, "l-shared").as_deref(), Some(PARENT));
}

fn build_link_chain(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    sorted: &[(&str, &ContainerFixture)],
    actor: &LiveActor,
) -> (Vec<(String, Value)>, Vec<String>) {
    let mut history: Vec<(String, Value)> = Vec::new();
    let mut linked: Vec<&str> = Vec::new();
    let mut all_deps: Vec<String> = Vec::new();
    for (idx, &(cid, ctr)) in sorted.iter().enumerate() {
        linked.push(cid);
        linked.sort_by(|a, b| compare_canonical_strings(a, b));
        all_deps.extend(ctr.path_hashes());
        all_deps.sort_by(|a, b| compare_canonical_strings(a, b));
        all_deps.dedup();
        let prev = history.last().map(|(h, _)| h.clone());
        let body = json!({
            "blobRewraps": [], "eventType": "document.link",
            "containerId": cid, "containerManifestHash": ctr.manifest_hash,
        });
        let signed = sign_access_event(
            rng,
            &AccessEventSignInput {
                object_kind: "document",
                object_id: SHARED,
                organization_id: ORG_ID,
                event_type: "document.link",
                previous_manifest_hash: prev.as_deref(),
                dependency_manifest_hashes: &all_deps,
                body: &body,
                event_id: &format!("00000000-0000-4000-8000-00000000008{idx}"),
                signed_at: &format!("2026-04-07T00:00:0{idx}.000Z"),
            },
            &actor.author,
        )
        .unwrap();
        let derived = derive_document_link_set_manifest_from_state(&json!({
            "version": 1, "documentId": SHARED, "organizationId": ORG_ID,
            "epoch": idx + 1, "previousManifestHash": prev,
            "eventHash": signed.event_hash, "linkedContainerIds": linked,
        }))
        .unwrap();
        let bundle = json!({
            "event": { "body": body, "event": signed.event, "eventHash": signed.event_hash },
            "manifest": derived.manifest, "manifestHash": derived.manifest_hash,
            "state": derived.state,
        });
        history.push((derived.manifest_hash, bundle));
    }
    (history, all_deps)
}

fn sign_shared_in_folders(
    host: &NativeCallbackHost,
    folders: &[(&str, &ContainerFixture)],
    ancestors: &[&ContainerFixture],
    actor: &LiveActor,
) -> Value {
    let mut rng = HostRng::new(host);
    let mut sorted = folders.to_vec();
    sorted.sort_by(|a, b| compare_canonical_strings(a.0, b.0));
    let dek = [0x9A_u8; 32];
    let comm = derive_document_content_key_commitment(SHARED, 1, &dek).unwrap();
    let wraps: Vec<_> = sorted
        .iter()
        .map(|&(cid, ctr)| {
            let target = DocumentDekWrapTarget {
                document_id: SHARED,
                content_key_epoch: 1,
                container_id: cid,
                container_manifest_hash: &ctr.manifest_hash,
                container_key_epoch_id: &ctr.key_epoch_id,
                container_key_epoch: 1,
                container_public_key_b64: &ctr.key_pk_b64,
            };
            wrap_document_dek_for_container(&mut rng, &target, &dek).unwrap()
        })
        .collect();
    let refs: Vec<Value> = wraps
        .iter()
        .map(DocumentContentKeyTargetEnvelopeWire::target_ref_json)
        .collect();
    let target_hash =
        compute_document_content_key_target_hash(&Value::Array(refs.clone())).unwrap();
    let (mut history, all_deps) = build_link_chain(&mut rng, &sorted, actor);
    let (head_hash, head) = history.pop().unwrap();
    let mut opening: Vec<String> = sorted
        .iter()
        .map(|(_, c)| c.manifest_hash.clone())
        .collect();
    opening.sort_by(|a, b| compare_canonical_strings(a, b));
    let sb = sign_document_content_key_bundle(
        &mut rng,
        &json!({
            "version": 1, "documentId": SHARED, "organizationId": ORG_ID,
            "linkSetManifestHash": head_hash, "openingContainerManifestHashes": opening,
            "authorizingManifestHashes": all_deps, "contentKeyEpoch": 1,
            "contentKeyCommitment": comm, "predecessorBridgeHash": Value::Null,
            "sealedKeyringHash": Value::Null,
            "signerUserId": actor.author.signer_user_id,
            "signerDeviceId": actor.author.signer_device_id,
            "signerKeyFingerprint": actor.signer_fp,
            "signedAt": "2026-04-07T00:00:05.000Z",
        }),
        &actor.author.signer_secret_key,
    )
    .unwrap();
    let mut bundles_map = serde_json::Map::new();
    for c in ancestors
        .iter()
        .copied()
        .chain(sorted.iter().map(|(_, c)| *c))
    {
        bundles_map.insert(
            c.manifest_hash.clone(),
            to_served_access_manifest_bundle(&c.bundle).unwrap(),
        );
    }
    for (mh, b) in history
        .iter()
        .chain(std::iter::once(&(head_hash.clone(), head)))
    {
        bundles_map.insert(mh.clone(), to_served_access_manifest_bundle(b).unwrap());
    }
    let active_mhs: Vec<String> = sorted
        .iter()
        .map(|(_, c)| c.manifest_hash.clone())
        .collect();
    let hist_mhs: Vec<&str> = history.iter().map(|(mh, _)| mh.as_str()).collect();
    let paths: Vec<Vec<String>> = sorted.iter().map(|(_, c)| c.path_hashes()).collect();
    let auth_paths: Vec<Value> = sorted.iter().map(|(_, c)| c.proj_wire.clone()).collect();
    let key_ids: Vec<String> = sorted.iter().map(|(_, c)| c.key_epoch_id.clone()).collect();
    let wrap_json: Vec<Value> = wraps
        .iter()
        .map(DocumentContentKeyTargetEnvelopeWire::to_json)
        .collect();
    json!({
        "bundles": bundles_map, "omittedBundles": [],
        "policyEvidenceByOrganization": { ORG_ID: { "organizationPayloads": [] } },
        "results": [{ "documentId": SHARED, "projection": {
            "documentId": SHARED, "organizationId": ORG_ID, "documentManifest": head_hash,
            "documentManifestHistory": hist_mhs, "documentContainerManifestHistory": [],
            "documentManifestContainerPaths": paths, "authorizingContainerPaths": auth_paths,
            "linkedContainerPublicPaths": [],
            "documentKekTargets": {
                "documentId": SHARED, "linkSetManifestHash": head_hash,
                "documentKeyTargetHash": target_hash, "linkedContainerManifestHashes": active_mhs,
                "linkedContainerKeyEpochIds": key_ids, "targets": refs,
            },
            "contentKeyBundle": {
                "documentId": SHARED, "contentKeyEpoch": 1, "contentKeyCommitment": comm,
                "linkSetManifestHash": head_hash, "targetHash": target_hash,
                "signedBundle": sb.signed_bundle, "bundleHash": sb.bundle_hash,
                "predecessorBridge": Value::Null, "sealedKeyring": Value::Null, "targets": wrap_json,
            },
        } }],
    })
}

fn assert_refused_followup_deletes_unlinked_folder(
    status: u16,
    answer: &Value,
    is_unlink_refusal: bool,
) {
    let (host, mut state, actor) = engine_with_trash_tree();
    purge_local_document_rows(&mut HostStoragePort::new(&host), "l-only").unwrap();
    upsert_synced_ctr(&host, &mut state, KEEP, Some(TRASH), "Keep", None);
    let slot = derive_organization_trash_system_slot(ORG_ID);
    let folders = [ROOT_ID, TRASH, PARENT, CHILD, KEEP];
    let projs = build_trash_purge_projections(
        &host,
        ORG_ID,
        folders,
        (SHARED, ONLY, &[][..]),
        (Some(slot.as_str()), true),
        &actor,
    );
    let links: &[&str] = if is_unlink_refusal {
        &[CHILD, KEEP, HOME]
    } else {
        &[CHILD, KEEP]
    };
    if is_unlink_refusal {
        add_home(&host, &mut state);
    }
    replace_document_container_links(
        &mut HostStoragePort::new(&host),
        SHARED,
        links,
        "2026-04-07T00:00:00.000Z",
    )
    .unwrap();
    let shared_proj = if is_unlink_refusal {
        let (cp, kp, hp) = (
            projs.folders.path_to(&host, CHILD),
            projs.folders.path_to(&host, KEEP),
            projs.folders.path_to(&host, HOME),
        );
        let anc: Vec<&ContainerFixture> =
            cp[..cp.len() - 1].iter().map(std::rc::Rc::as_ref).collect();
        let three = [
            (CHILD, cp.last().unwrap().as_ref()),
            (KEEP, kp.last().unwrap().as_ref()),
            (HOME, hp.last().unwrap().as_ref()),
        ];
        sign_shared_in_folders(&host, &three, &anc, &actor)
    } else {
        projs.shared_proj.clone()
    };
    let proof = RefCell::new(None);
    let mock = PurgeMock {
        shared_proj: &shared_proj,
        fail_second_unlink: is_unlink_refusal.then_some((status, answer)),
        fail_purge: (!is_unlink_refusal).then_some((status, answer)),
        ..serving(&projs, &proof)
    };
    let (result, ops) = run_purge(
        &host,
        &mut state,
        &crate::test_host::PurgeRpc::empty_trash(TRASH),
        &mock,
    );
    assert!(result.ok, "{status}/{is_unlink_refusal}: {result:?}");
    let data = crate::test_host::parse_workflow_data_json(&result);
    assert_eq!(data["keptDocumentCount"], 1, "{data}");
    let (del, kept, shown) = if is_unlink_refusal {
        (json!([CHILD, PARENT]), json!([KEEP]), KEEP)
    } else {
        (json!([KEEP]), json!([CHILD, PARENT]), CHILD)
    };
    assert_eq!(
        data["deletedContainerIds"], del,
        "{status}/{is_unlink_refusal}: {ops:?}"
    );
    assert_eq!(
        data["keptContainerIds"], kept,
        "{status}/{is_unlink_refusal}: {ops:?}"
    );
    assert_eq!(
        shown_folder(&host, "l-shared").as_deref(),
        Some(shown),
        "{ops:?}"
    );
}

#[test]
fn a_folder_that_a_document_was_unlinked_from_is_deleted_when_a_later_unlink_or_purge_is_refused() {
    let refusals = [
        (409_u16, json!({ "error": "Changed" }), true),
        (
            404,
            json!({ "code": "container_not_found", "error": "Not found" }),
            true,
        ),
        (403, json!({ "error": "Forbidden" }), true),
        (409, json!({ "error": "Changed" }), false),
    ];
    for (status, answer, is_unlink_refusal) in refusals {
        assert_refused_followup_deletes_unlinked_folder(status, &answer, is_unlink_refusal);
    }
}
