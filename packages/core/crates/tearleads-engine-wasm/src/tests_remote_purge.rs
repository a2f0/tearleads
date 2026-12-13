//! End-to-end tests for remote tape-driven `emptyTrash` and `purgeContainer`:
//! verifies shared-document unlink, exclusive-document purge, leaf-first
//! `DELETE /containers/{id}`, local DB + tombstone cleanup, queued lane drop,
//! and `primary_doc_cache` invalidation.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::{get_container, get_container_tombstone};
use tearleads_client::repos::documents::{
    get_document_projection, replace_document_container_links,
};
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;
use tearleads_engine::sync::crypto_dek::derive_document_content_key_commitment;
use tearleads_engine::sync::crypto_dek_wrap::{
    DocumentContentKeyTargetEnvelopeWire, DocumentDekWrapTarget,
    compute_document_content_key_target_hash, sign_document_content_key_bundle,
    wrap_document_dek_for_container,
};
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
};
use tearleads_engine::sync::projections_wire::{
    DecodedDocumentProjectionItem, HeldProjectionCitations,
    decode_document_writer_projections_batch, to_served_access_manifest_bundle,
};

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::{PrimaryDocCacheLookup, WasmEngineState};
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::tests_live_sync_fixtures::{
    LiveActor, build_container_fixture, build_doc_projection_fixture, call_cmd, call_ok,
    deliver_http_json, find_http_effect,
};
use crate::tests_mutations::ROOT_ID;

fn build_two_step_link_bundles(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    org_id: &str,
    document_id: &str,
    sorted_ids: &[&str],
    ctr_mhs: &[String],
    sorted_mhs: &[String],
    actor: &LiveActor,
) -> (String, String, Value, Value) {
    let doc_body_1 = json!({ "blobRewraps": [], "eventType": "document.link", "containerId": sorted_ids[0], "containerManifestHash": ctr_mhs[0] });
    let doc_signed_1 = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: org_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: std::slice::from_ref(&ctr_mhs[0]),
            body: &doc_body_1,
            event_id: "00000000-0000-4000-8000-000000000033",
            signed_at: "2026-04-07T00:00:00.000Z",
        },
        &actor.author,
    )
    .unwrap();
    let doc_derived_1 = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": document_id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": doc_signed_1.event_hash, "linkedContainerIds": [sorted_ids[0]],
    }))
    .unwrap();
    let doc_body_2 = json!({ "blobRewraps": [], "eventType": "document.link", "containerId": sorted_ids[1], "containerManifestHash": ctr_mhs[1] });
    let doc_signed_2 = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: org_id,
            event_type: "document.link",
            previous_manifest_hash: Some(&doc_derived_1.manifest_hash),
            dependency_manifest_hashes: sorted_mhs,
            body: &doc_body_2,
            event_id: "00000000-0000-4000-8000-000000000034",
            signed_at: "2026-04-07T00:00:01.000Z",
        },
        &actor.author,
    )
    .unwrap();
    let doc_derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": document_id, "organizationId": org_id, "epoch": 2,
        "previousManifestHash": doc_derived_1.manifest_hash, "eventHash": doc_signed_2.event_hash, "linkedContainerIds": sorted_ids,
    }))
    .unwrap();
    let b1 = json!({
        "event": { "body": doc_body_1, "event": doc_signed_1.event, "eventHash": doc_signed_1.event_hash },
        "manifest": doc_derived_1.manifest, "manifestHash": doc_derived_1.manifest_hash, "state": doc_derived_1.state,
    });
    let b2 = json!({
        "event": { "body": doc_body_2, "event": doc_signed_2.event, "eventHash": doc_signed_2.event_hash },
        "manifest": doc_derived.manifest, "manifestHash": doc_derived.manifest_hash, "state": doc_derived.state,
    });
    (
        doc_derived_1.manifest_hash,
        doc_derived.manifest_hash,
        b1,
        b2,
    )
}

fn build_multi_ctr_doc_projection(
    host: &NativeCallbackHost,
    org_id: &str,
    container_ids: &[&str],
    document_id: &str,
    actor: &LiveActor,
) -> Value {
    let mut rng = HostRng::new(host);
    let mut sorted_ids = container_ids.to_vec();
    sorted_ids.sort_by(|a, b| compare_canonical_strings(a, b));
    let ctrs: Vec<_> = sorted_ids
        .iter()
        .map(|cid| build_container_fixture(&mut rng, org_id, cid, actor))
        .collect();
    let dek = [0x9A_u8; 32];
    let commitment = derive_document_content_key_commitment(document_id, 1, &dek).unwrap();
    let wraps: Vec<_> = sorted_ids
        .iter()
        .zip(&ctrs)
        .map(|(cid, ctr)| {
            wrap_document_dek_for_container(
                &mut rng,
                &DocumentDekWrapTarget {
                    document_id,
                    content_key_epoch: 1,
                    container_id: cid,
                    container_manifest_hash: &ctr.manifest_hash,
                    container_key_epoch_id: &ctr.key_epoch_id,
                    container_key_epoch: 1,
                    container_public_key_b64: &ctr.key_pk_b64,
                },
                &dek,
            )
            .unwrap()
        })
        .collect();
    let target_refs: Vec<Value> = wraps
        .iter()
        .map(DocumentContentKeyTargetEnvelopeWire::target_ref_json)
        .collect();
    let target_hash =
        compute_document_content_key_target_hash(&Value::Array(target_refs.clone())).unwrap();
    let ctr_mhs: Vec<String> = ctrs.iter().map(|c| c.manifest_hash.clone()).collect();
    let mut sorted_mhs = ctr_mhs.clone();
    sorted_mhs.sort_by(|a, b| compare_canonical_strings(a, b));
    let (mh1, mh2, doc_bundle_1, doc_bundle_2) = build_two_step_link_bundles(
        &mut rng,
        org_id,
        document_id,
        &sorted_ids,
        &ctr_mhs,
        &sorted_mhs,
        actor,
    );
    let signed_bundle = sign_document_content_key_bundle(
        &mut rng,
        &json!({
            "version": 1, "documentId": document_id, "organizationId": org_id,
            "linkSetManifestHash": mh2, "openingContainerManifestHashes": sorted_mhs,
            "authorizingManifestHashes": sorted_mhs, "contentKeyEpoch": 1, "contentKeyCommitment": commitment,
            "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
            "signerUserId": actor.author.signer_user_id, "signerDeviceId": actor.author.signer_device_id,
            "signerKeyFingerprint": actor.signer_fp, "signedAt": "2026-04-07T00:00:01.000Z",
        }),
        &actor.author.signer_secret_key,
    )
    .unwrap();
    let mut bundles_map: serde_json::Map<String, Value> = ctrs
        .iter()
        .map(|c| {
            (
                c.manifest_hash.clone(),
                to_served_access_manifest_bundle(&c.bundle).unwrap(),
            )
        })
        .collect();
    for (mh, b) in [(&mh1, &doc_bundle_1), (&mh2, &doc_bundle_2)] {
        bundles_map.insert(mh.clone(), to_served_access_manifest_bundle(b).unwrap());
    }
    json!({
        "bundles": bundles_map, "omittedBundles": [],
        "policyEvidenceByOrganization": { org_id: { "organizationPayloads": [] } },
        "results": [{
            "documentId": document_id,
            "projection": {
                "documentId": document_id, "organizationId": org_id, "documentManifest": mh2,
                "documentManifestHistory": [mh1], "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": ctr_mhs.iter().map(|h| json!([h])).collect::<Vec<_>>(),
                "authorizingContainerPaths": ctrs.iter().map(|c| c.proj_wire.clone()).collect::<Vec<_>>(),
                "linkedContainerPublicPaths": [],
                "documentKekTargets": {
                    "documentId": document_id, "linkSetManifestHash": mh2,
                    "documentKeyTargetHash": target_hash, "linkedContainerManifestHashes": ctr_mhs,
                    "linkedContainerKeyEpochIds": ctrs.iter().map(|c| c.key_epoch_id.clone()).collect::<Vec<_>>(),
                    "targets": target_refs,
                },
                "contentKeyBundle": {
                    "documentId": document_id, "contentKeyEpoch": 1, "contentKeyCommitment": commitment,
                    "linkSetManifestHash": mh2, "targetHash": target_hash,
                    "signedBundle": signed_bundle.signed_bundle, "bundleHash": signed_bundle.bundle_hash,
                    "predecessorBridge": Value::Null, "sealedKeyring": Value::Null,
                    "targets": wraps.iter().map(DocumentContentKeyTargetEnvelopeWire::to_json).collect::<Vec<_>>(),
                },
            },
        }],
    })
}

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

#[allow(clippy::too_many_arguments)]
fn drive_purge_tape(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mut cur: Value,
    doc_shared: &str,
    doc_only: &str,
    shared_proj: &Value,
    only_proj: &Value,
    child_ctr_batch: &Value,
) -> (Value, Vec<String>) {
    let mut mutating_order = Vec::new();
    for _ in 0..16 {
        if !cur["lastWorkflowResult"].is_null() {
            break;
        }
        let Some((req_id, method, url, _)) = find_http_effect(&cur) else {
            break;
        };
        if method == "POST" && url.contains("/documents/writer-projections/query") {
            let body = decode_send_http_body(&cur);
            let proj = if body.to_string().contains(doc_shared) {
                shared_proj
            } else {
                only_proj
            };
            cur = deliver_http_json(host, state, req_id, 200, proj);
        } else if method == "POST" && url.contains("/containers/writer-projections/query") {
            cur = deliver_http_json(host, state, req_id, 200, child_ctr_batch);
        } else if method == "GET" && url.contains("/attachments") {
            cur = deliver_http_json(host, state, req_id, 200, &json!([]));
        } else if method == "POST" && url.contains("/unlink") {
            mutating_order.push(format!("UNLINK:{url}"));
            cur = deliver_http_json(host, state, req_id, 200, &json!({ "ok": true }));
        } else if method == "POST" && url.contains("/purge") {
            mutating_order.push(format!("PURGE:{url}"));
            let req_body = decode_send_http_body(&cur);
            let batch = decode_document_writer_projections_batch(
                only_proj,
                &[doc_only.to_owned()],
                &HeldProjectionCitations::default(),
            )
            .unwrap();
            let DecodedDocumentProjectionItem::Projection {
                projection: dec, ..
            } = &batch.results[0]
            else {
                panic!("missing decoded projection");
            };
            let dm = dec["documentManifest"].clone();
            cur = deliver_http_json(
                host,
                state,
                req_id,
                200,
                &json!({
                    "documentId": doc_only,
                    "purgedAt": "2026-04-07T00:05:00.000Z",
                    "purgeEvent": { "event": req_body["event"], "body": req_body["body"] },
                    "documentManifest": dm,
                }),
            );
        } else if method == "DELETE" && url.contains("/containers/") {
            mutating_order.push(format!("DELETE:{url}"));
            cur = deliver_http_json(
                host,
                state,
                req_id,
                200,
                &json!({ "deletedAt": "2026-04-07T00:05:01.000Z" }),
            );
        } else {
            panic!(
                "unexpected HTTP step during purge/emptyTrash: {method} {url}\nmutating_order={mutating_order:?}\ncur={cur}"
            );
        }
    }
    (cur, mutating_order)
}

fn setup_trash_tree(host: &NativeCallbackHost, state: &mut WasmEngineState, ids: [&str; 6]) {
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
    replace_document_container_links(
        &mut storage,
        doc_shared,
        &[child_f, keep_f],
        "2026-04-07T00:00:00.000Z",
    )
    .unwrap();
    replace_document_container_links(
        &mut storage,
        doc_only,
        &[child_f],
        "2026-04-07T00:00:00.000Z",
    )
    .unwrap();
    state.primary_doc_cache.insert(
        child_f.to_owned(),
        "stale".to_owned(),
        Some(doc_only.to_owned()),
    );
    let _ = call_ok(
        host,
        state,
        "syncRequestCrawl",
        &json!({ "containerId": child_f }),
    );
}

#[test]
fn remote_empty_trash_and_purge_unlink_purge_delete_leaf_first_and_clear_cache_lanes() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let trash_id = "20000000-0000-4000-8000-000000000050";
    let parent_f = "20000000-0000-4000-8000-000000000051";
    let child_f = "20000000-0000-4000-8000-000000000052";
    let keep_f = "20000000-0000-4000-8000-000000000053";
    let doc_shared = "30000000-0000-4000-8000-000000000051";
    let doc_only = "30000000-0000-4000-8000-000000000052";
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

    let shared_proj =
        build_multi_ctr_doc_projection(&host, ORG_ID, &[child_f, keep_f], doc_shared, &actor);
    let only_proj = build_doc_projection_fixture(&host, ORG_ID, child_f, doc_only, &actor);
    let child_ctr_batch = wrap_container_projection_batch(&only_proj.projection, child_f);
    let start = call_ok(
        &host,
        &mut state,
        "emptyTrash",
        &json!({ "trashContainerId": trash_id }),
    )["syncStatus"]
        .clone();
    let (cur, mutating_order) = drive_purge_tape(
        &host,
        &mut state,
        start,
        doc_shared,
        doc_only,
        &shared_proj,
        &only_proj.projection,
        &child_ctr_batch,
    );
    let wf = &cur["lastWorkflowResult"];
    assert_eq!(wf["ok"], true, "workflow failed: {wf}");
    assert_eq!(wf["data"]["purgedDocumentCount"], 1);
    assert_eq!(wf["data"]["unlinkedDocumentCount"], 1);
    assert_eq!(
        wf["data"]["deletedContainerIds"],
        json!([child_f, parent_f])
    );
    let pos = |p: &str, id: &str| {
        mutating_order
            .iter()
            .position(|s| s.starts_with(p) && s.contains(id))
    };
    assert!(pos("DELETE:", child_f).unwrap() < pos("DELETE:", parent_f).unwrap());
    assert!(pos("UNLINK:", doc_shared).is_some() && pos("PURGE:", doc_only).is_some());
    assert!(matches!(
        state.primary_doc_cache.get(child_f, "stale"),
        PrimaryDocCacheLookup::Miss
    ));
    let mut storage = HostStoragePort::new(&host);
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
    assert!(find_http_effect(&call_ok(&host, &mut state, "syncStep", &json!({}))).is_none());
    assert_remote_purge_deletes_target(
        &host,
        &mut state,
        &shared_proj,
        &only_proj.projection,
        &child_ctr_batch,
        doc_shared,
        doc_only,
    );
}

#[allow(clippy::too_many_arguments)]
fn assert_remote_purge_deletes_target(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    shared_proj: &Value,
    only_proj: &Value,
    child_ctr_batch: &Value,
    doc_shared: &str,
    doc_only: &str,
) {
    let purge_f = "20000000-0000-4000-8000-000000000054";
    upsert_synced_ctr(host, state, purge_f, Some(ROOT_ID), "PurgeMe", None);
    let p_start = call_ok(
        host,
        state,
        "purgeContainer",
        &json!({ "containerId": purge_f }),
    )["syncStatus"]
        .clone();
    let (p_end, p_ops) = drive_purge_tape(
        host,
        state,
        p_start,
        doc_shared,
        doc_only,
        shared_proj,
        only_proj,
        child_ctr_batch,
    );
    assert_eq!(p_end["lastWorkflowResult"]["ok"], true);
    assert!(
        p_ops
            .iter()
            .any(|s| s.starts_with("DELETE:") && s.contains(purge_f))
    );
    assert!(
        get_container(&mut HostStoragePort::new(host), purge_f)
            .unwrap()
            .is_none()
    );
}
