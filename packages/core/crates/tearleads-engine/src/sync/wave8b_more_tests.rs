//! Additional targeted Wave 8B tests for external-authority group warmup
//! chasing, fresh pending attachment upload list-skipping, container batch &
//! container metadata projection verification, and local-SQLite pinned
//! descendant recitation without projection fetches.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpResponse};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::intent_ops::new_container_move_intent;
use tearleads_client::repos::intents::upsert_local_intent;
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_client::repos::waiting_moves::OutgoingWrites;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::read_artifact;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::{BlobStorePort, MemoryBlobStore};
use crate::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind,
};
use crate::crdt::{create_document_with_peer_id, encode_base64, export_updates_since};
use crate::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
use crate::test_support::{FixedClock, TestRng, seed_document_stub};

use super::attachments::AttachmentAccessMaterial;
use super::document_sync_types::WriterKeyIdentity;
use super::executor::DefaultSyncLaneExecutor;
use super::mutations::{
    ContainerMutationContext, derive_container_manifest_from_state, recite_held_pinned_descendants,
};
use super::projections_citations::{
    HeldProjectionCitations, complete_served_access_manifest_bundle,
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use super::step_attach_upload::{UploadPendingAttachmentsStep, UploadPhase};
use super::step_http::SyncStepProgress;
use super::step_machine_attach_security_tests::{SEC_ENV, sec_deps, sec_json_resp};
use super::step_machine_repair_fixture::{TestActor, build_stale_ancestor_doc_fixture};
use super::step_projection::FetchVerifiedProjectionStep;
use super::{artifact_from_json, hex_lower};

#[test]
fn upload_pending_skips_list_bindings_when_all_fresh_and_lists_when_requeued() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    seed_document_stub(&mut db, "note", "loc-up", "doc-up");

    let payload = b"fresh attachment payload bytes";
    let sha = hex_lower(&sha256_bytes(payload));
    let doc = create_document_with_peer_id(21).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    add_document_attachments(
        &doc,
        &[DocumentAttachment {
            slot_id: "slot-1".to_owned(),
            name: "f.bin".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: payload.len() as u64,
            content_sha256: sha.clone(),
        }],
    )
    .unwrap();
    let blob = export_updates_since(&doc, None).unwrap();
    append_history_updates(
        &mut db,
        &[DocumentHistoryUpdate {
            id: "row-up-1".to_owned(),
            app_kind: "note".to_owned(),
            local_id: "loc-up".to_owned(),
            update_data: encode_base64(&blob),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "u1".to_owned(),
                partial: None,
                rekey_count: 0,
            },
            created_at: SEC_ENV.now_iso.to_owned(),
        }],
    )
    .unwrap();

    let mut blobs = MemoryBlobStore::default();
    blobs.write_blob("blob-key-1", payload).unwrap();
    let mut pending = PendingAttachmentRecord {
        local_id: "loc-up".to_owned(),
        slot_id: "slot-1".to_owned(),
        name: "f.bin".to_owned(),
        mime_type: Some("application/octet-stream".to_owned()),
        storage_key: "blob-key-1".to_owned(),
        byte_length: i64::try_from(payload.len()).unwrap(),
        content_sha256: sha,
        created_at: SEC_ENV.now_iso.to_owned(),
        requeued: false,
        upload: None,
    };
    upsert_pending_attachment(&mut db, &pending).unwrap();

    let access = AttachmentAccessMaterial {
        organization_id: "org-1".to_owned(),
        document_manifest_hash: "a".repeat(64),
        authorizing_container_path_refs: json!([]),
        authorizing_container_manifest_hashes: Vec::new(),
        wrap_targets: Vec::new(),
        container_public_keys_by_epoch_id: StringMap::new(),
    };
    let folder = json!({
        "containerId": "ctr-1", "containerKeyEpochId": "key-1", "containerKeyPublicKey": "pk",
    });
    let document = json!({
        "documentManifest": { "state": { "linkedContainerIds": ["ctr-1"] } },
        "authorizingContainerPaths": [{
            "path": [{ "manifestHash": "b".repeat(64), "state": folder }],
            "containerKeks": [{ "containerKeyEpochId": "key-1", "containerKeyEpoch": 1 }],
        }],
    });
    let actor = TestActor::new(94, "org-1", "alice", "dev-1");
    let mut exec = DefaultSyncLaneExecutor::new(actor.author, actor.caller_keys, "note", 21);
    let mut rng = TestRng(0x94);
    let mut held = HeldProjectionCitations::default();
    let mut warmed = BTreeSet::new();

    // All fresh -> MUST skip GET /documents/doc-up/attachments and initiate multipart directly.
    let mut deps = sec_deps(&mut exec, &mut db, Some(&mut blobs), &mut rng, &mut held);
    let mut fresh_step = UploadPendingAttachmentsStep::new(
        "loc-up".to_owned(),
        "doc-up".to_owned(),
        document.clone(),
        access.clone(),
    );
    let SyncStepProgress::NeedHttp(req_fresh) =
        fresh_step.step(&mut deps, None, &mut warmed).unwrap()
    else {
        panic!("expected multipart initiate request for fresh pending upload");
    };
    assert_eq!(req_fresh.method, HttpMethod::Post);
    assert!(
        req_fresh.url.ends_with("/blobs/stages/multipart"),
        "expected direct multipart initiate, got {}",
        req_fresh.url
    );

    // Requeued row -> MUST list existing server bindings first via GET /documents/doc-up/attachments.
    pending.requeued = true;
    upsert_pending_attachment(deps.storage, &pending).unwrap();
    let mut requeued_step = UploadPendingAttachmentsStep::new(
        "loc-up".to_owned(),
        "doc-up".to_owned(),
        document.clone(),
        access,
    );
    let SyncStepProgress::NeedHttp(req_list) =
        requeued_step.step(&mut deps, None, &mut warmed).unwrap()
    else {
        panic!("expected GET /documents/doc-up/attachments for requeued pending upload");
    };
    assert_eq!(req_list.method, HttpMethod::Get);
    assert!(req_list.url.ends_with("/documents/doc-up/attachments"));

    // Each round asks again for a move.
    let now = SEC_ENV.now_iso;
    replace_document_container_links(deps.storage, "doc-up", &["ctr-1"], now).unwrap();
    let (id, at) = ("m".to_owned(), now.to_owned());
    let waiting =
        new_container_move_intent(id, "ctr-1", "ctr-2", "ctr-0".to_owned(), false, at, now);
    upsert_local_intent(deps.storage, &waiting).unwrap();
    fresh_step.phase = UploadPhase::StartRound;
    let SyncStepProgress::Done(held) = fresh_step.step(&mut deps, None, &mut warmed).unwrap()
    else {
        panic!("sent while a move waits");
    };
    assert_eq!(held.outgoing, OutgoingWrites::HeldByMove);
}

#[test]
fn projection_batch_targets_verify_container_batch_and_container_metadata() {
    let org_id = "11111111-2222-4333-8444-555555555555";
    let uid = "44444444-5555-4666-8777-888888888888";
    let did = "55555555-6666-4777-8888-999999999999";
    // The document that the signed head of the leaf folder names.
    let doc_id = "meta-ctr-leaf-direct";
    let actor = TestActor::new(95, org_id, uid, did);
    let mut rng = TestRng(0x95);
    let (doc_batch, _, _) =
        build_stale_ancestor_doc_fixture(&mut rng, &actor, org_id, doc_id, false);
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    let mut exec =
        DefaultSyncLaneExecutor::new(actor.author.clone(), actor.caller_keys.clone(), "note", 7);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(uid, did, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    )
    .unwrap();
    let mut held = HeldProjectionCitations::default();
    let mut warmed = BTreeSet::new();
    let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut held);

    // 1) ContainerBatch: valid primary + valid extra + tampered extra -> valid cached, tampered dropped.
    let mut cbatch = doc_batch.clone();
    let doc_auth_c = cbatch["results"][0]["projection"]["authorizingContainerPaths"][0].clone();
    cbatch["results"] = json!([{ "containerId": "ctr-leaf-direct", "projection": doc_auth_c }]);
    let root_mh = cbatch["results"][0]["projection"]["path"][0].clone();
    let root_kek = cbatch["results"][0]["projection"]["containerKeks"][0].clone();
    let good_extra = json!({
        "containerId": "ctr-root", "organizationId": org_id,
        "parentContainerId": Value::Null, "metadataDocumentId": "meta-ctr-root",
        "path": [root_mh], "containerKeks": [root_kek],
    });
    let mut bad_proj = cbatch["results"][0]["projection"].clone();
    bad_proj["containerId"] = Value::String("ctr-bad".to_owned());
    let arr = cbatch["results"].as_array_mut().unwrap();
    arr.push(json!({ "containerId": "ctr-root", "projection": good_extra }));
    arr.push(json!({ "containerId": "ctr-bad", "projection": bad_proj }));
    let mut step_cb = FetchVerifiedProjectionStep::container_batch(
        "ctr-leaf-direct",
        vec!["ctr-root".to_owned(), "ctr-bad".to_owned()],
    );
    let SyncStepProgress::NeedHttp(req_cb) = step_cb.step(&mut deps, None, &mut warmed).unwrap()
    else {
        panic!("expected container batch query");
    };
    assert!(req_cb.url.ends_with("/containers/writer-projections/query"));
    let SyncStepProgress::Done(primary_c) = step_cb
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &cbatch))),
            &mut warmed,
        )
        .unwrap()
    else {
        panic!("expected verified primary container projection");
    };
    assert_eq!(primary_c["containerId"], "ctr-leaf-direct");
    assert!(
        deps.exec
            .cached_verified_container_projection("ctr-root")
            .is_some()
    );
    assert!(
        deps.exec
            .cached_verified_container_projection("ctr-bad")
            .is_none()
    );

    // 2) ContainerMetadata: includeMetadataDocument=true verifies and caches both.
    let mut meta_batch = doc_batch.clone();
    let mut doc_proj = meta_batch["results"][0]["projection"].clone();
    let auth_container = doc_proj
        .as_object_mut()
        .unwrap()
        .remove("authorizingContainerPaths")
        .unwrap()[0]
        .clone();
    meta_batch["results"] = json!([{
        "containerId": "ctr-leaf-direct",
        "projection": auth_container,
        "metadataDocument": doc_proj,
    }]);
    let mut step_cm = FetchVerifiedProjectionStep::container_metadata_batch(
        "ctr-leaf-direct",
        doc_id,
        Vec::new(),
    );
    let SyncStepProgress::NeedHttp(req_cm) = step_cm.step(&mut deps, None, &mut warmed).unwrap()
    else {
        panic!("expected container metadata query");
    };
    let body_cm: Value = serde_json::from_slice(&req_cm.body).unwrap();
    assert_eq!(body_cm["includeMetadataDocument"], Value::Bool(true));
    let SyncStepProgress::Done(meta_proj) = step_cm
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &meta_batch))),
            &mut warmed,
        )
        .unwrap()
    else {
        panic!("expected verified container metadata projection");
    };
    assert_eq!(meta_proj["documentId"], doc_id);
}

#[test]
fn recite_held_pinned_descendants_recites_from_local_sqlite_without_projection_fetch() {
    let org_id = "11111111-2222-4333-8444-555555555555";
    let uid = "44444444-5555-4666-8777-888888888888";
    let did = "55555555-6666-4777-8888-999999999999";
    let doc_id = "33333333-4444-4555-8666-777777777777";
    let actor = TestActor::new(96, org_id, uid, did);
    let mut rng = TestRng(0x96);
    let (_, leaf_batch, _) =
        build_stale_ancestor_doc_fixture(&mut rng, &actor, org_id, doc_id, false);
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();

    // Seed containers + monotonic checkpoints + cached manifest bundles from leaf_batch.
    let path_hashes = leaf_batch["results"][0]["projection"]["path"]
        .as_array()
        .unwrap();
    let bundles_obj = leaf_batch["bundles"].as_object().unwrap();
    let mut prev_cid: Option<String> = None;
    let mut manifest_rows = Vec::new();
    let mut full_by_cid = StringMap::new();
    for h_val in path_hashes {
        let mh = h_val.as_str().unwrap().to_owned();
        let bundle = &bundles_obj[&mh];
        let cid = bundle["manifest"]["objectId"].as_str().unwrap().to_owned();
        let _ = full_by_cid.insert(
            cid.clone(),
            complete_served_access_manifest_bundle(bundle).unwrap(),
        );
        let epoch = bundle["manifest"]["epoch"].as_i64().unwrap();
        upsert_container(
            &mut db,
            &ContainerRecord {
                id: cid.clone(),
                organization_id: org_id.to_owned(),
                parent_id: prev_cid.clone(),
                metadata_document_id: Some(format!("meta-{cid}")),
                system_slot: None,
                display_name: None,
                icon: None,
                effective_access_level: "admin".to_owned(),
                root_lane_member: prev_cid.is_none(),
                local_created_at: SEC_ENV.now_iso.to_owned(),
                local_updated_at: SEC_ENV.now_iso.to_owned(),
                server_created_at: Some(SEC_ENV.now_iso.to_owned()),
                server_updated_at: Some(SEC_ENV.now_iso.to_owned()),
            },
        )
        .unwrap();
        let _ = advance_access_manifest_checkpoint(
            &mut db,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: org_id.to_owned(),
                object_id: cid.clone(),
                epoch,
                manifest_hash: mh.clone(),
                updated_at: SEC_ENV.now_iso.to_owned(),
            },
        )
        .unwrap();
        let digest = compute_access_manifest_bundle_digest(bundle).unwrap();
        manifest_rows.push(VerifiedAccessManifestBundle {
            manifest_hash: mh,
            organization_id: org_id.to_owned(),
            object_kind: "container".to_owned(),
            object_id: cid.clone(),
            epoch,
            bundle_json: serde_json::to_string(bundle).unwrap(),
            bundle_digest: digest,
            verified_at: SEC_ENV.now_iso.to_owned(),
        });
        prev_cid = Some(cid);
    }
    write_verified_manifest_bundles(&mut db, &manifest_rows, SEC_ENV.now_iso).unwrap();

    let clock = FixedClock(1_775_044_800_000);
    let mut http = DynamicMockHttp::new(|req| {
        assert!(
            !req.url.contains("writer-projections"),
            "recite_held_pinned_descendants must NOT fetch writer projections: {}",
            req.url
        );
        assert!(req.url.ends_with("/recite"), "unexpected URL {}", req.url);
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = req
            .url
            .split("/containers/")
            .nth(1)
            .unwrap()
            .trim_end_matches("/recite");
        let ev_art = artifact_from_json(&body["event"]).unwrap();
        let ev_hash = read_artifact(Some(&ev_art), "ev", |v| {
            let ev = AccessEvent::normalize(v)?;
            Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&access_event_hash(&ev)?))
        })
        .unwrap()
        .unwrap();
        let prev_b = full_by_cid.get(cid).unwrap();
        let prev_st = &prev_b["state"];
        let epoch = prev_b["manifest"]["epoch"].as_u64().unwrap() + 1;
        let derived = derive_container_manifest_from_state(&json!({
            "version": 1, "containerId": cid, "organizationId": org_id, "epoch": epoch,
            "previousManifestHash": prev_b["manifestHash"], "eventHash": ev_hash,
            "parentContainerId": prev_st["parentContainerId"],
            "parentManifestHash": prev_st["parentManifestHash"],
            "metadataDocumentId": prev_st["metadataDocumentId"],
            "systemSlot": prev_st["systemSlot"],
            "containerKeyEpochId": prev_st["containerKeyEpochId"],
            "containerKeyPublicKey": prev_st["containerKeyPublicKey"],
            "directGrants": prev_st["directGrants"],
            "referencedPrincipalHeads": prev_st["referencedPrincipalHeads"],
            "referencedUserDeviceHeads": prev_st["referencedUserDeviceHeads"],
        }))
        .unwrap();
        let served = to_served_access_manifest_bundle(&json!({
            "event": { "body": body["body"], "event": body["event"], "eventHash": ev_hash },
            "manifest": derived.manifest, "manifestHash": derived.manifest_hash,
            "state": derived.state,
        }))
        .unwrap();
        let digest = compute_access_manifest_bundle_digest(&served).unwrap();
        let resp = json!({
            "bundleDigest": digest,
            "containerId": cid,
            "organizationId": org_id,
            "parentId": prev_st["parentContainerId"],
            "systemSlot": Value::Null,
            "manifestHead": { "epoch": epoch, "manifestHash": body["expectedManifestHash"] },
            "eventHash": ev_hash,
            "createdAt": SEC_ENV.now_iso,
            "updatedAt": SEC_ENV.now_iso,
        });
        HttpResponse {
            status: 200,
            headers: vec![HttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: serde_json::to_vec(&resp).unwrap(),
        }
    });
    let mut client = authed_mock_client(&mut http, &clock);
    let mut signers = super::WriterKeyMap::new();
    let _ = signers.insert(
        WriterKeyIdentity::new(uid, did, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    );
    let user_targets = StringMap::new();
    let group_policies = StringMap::new();
    let ctx = ContainerMutationContext {
        author: &actor.author,
        caller_keys: &actor.caller_keys,
        user_targets: &user_targets,
        user_chain_histories: None,
        group_policies: &group_policies,
        signer_public_keys: &signers,
        now_iso: SEC_ENV.now_iso,
    };
    let recited = recite_held_pinned_descendants(
        &mut db,
        &mut client,
        &mut rng,
        org_id,
        &["ctr-root".to_owned()],
        &ctx,
    )
    .unwrap();
    assert!(!recited.is_empty(), "expected pinned descendants to recite");
    assert!(recited.contains(&"ctr-mid".to_owned()));
    assert!(recited.contains(&"ctr-leaf-direct".to_owned()));
}
