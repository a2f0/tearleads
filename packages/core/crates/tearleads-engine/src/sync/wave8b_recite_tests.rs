//! Local-SQLite pinned descendant recitation test split out of `wave8b_more_tests`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::read_artifact;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
use crate::test_support::{FixedClock, TestRng};

use super::document_sync_types::WriterKeyIdentity;
use super::mutations::{
    ContainerMutationContext, derive_container_manifest_from_state, recite_held_pinned_descendants,
};
use super::projections_citations::{
    complete_served_access_manifest_bundle, compute_access_manifest_bundle_digest,
    to_served_access_manifest_bundle,
};
use super::step_machine_attach_security_tests::SEC_ENV;
use super::step_machine_repair_fixture::{TestActor, build_stale_ancestor_doc_fixture};
use super::{artifact_from_json, hex_lower};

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
        unread_groups: None,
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
