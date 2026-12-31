//! Security regression tests for multi-step `DocumentLinkSetManifest` chain
//! verification (`verify_document_writer_projection` + `FetchVerifiedProjectionStep`):
//! - Genesis-first ordering of newest-first `documentManifestHistory` and head-only checkpointing.
//! - Cross-manifest container lineage floor rollback refusal (`record_document_chain_floors`).
//! - Duplicate-head, unreferenced-bundle, missing-predecessor, and tampered-head refusals
//!   leaving no SQLite `access_manifest_checkpoints` rows persisted.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, get_access_manifest_checkpoint,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::crawl::cited_paths;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::mutations::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
    verify_document_writer_projection,
};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::proj::projections_wire::{
    decode_document_writer_projections_batch, to_served_access_manifest_bundle,
};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_trust::extract_document_projection_item;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::SyncStepProgress;
use crate::sync::steps::step_machine_attach_security_tests::sec_deps;
use crate::sync::steps::step_machine_repair_fixture::{
    TestActor, build_stale_ancestor_repair_sequence,
};

const ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
const USER_ID: &str = "44444444-5555-4666-8777-888888888888";
const DEV_ID: &str = "55555555-6666-4777-8888-999999999999";
const DOC_ID: &str = "33333333-4444-4555-8666-777777777777";

struct DocStepSpec<'a> {
    event_id: &'a str,
    event_type: &'a str,
    epoch: u64,
    prev_mh: Option<&'a str>,
    target_cid: &'a str,
    target_mh: &'a str,
    deps: &'a [String],
    linked_cids: &'a [&'a str],
    signed_at: &'a str,
}

fn sign_doc_step(rng: &mut TestRng, actor: &TestActor, spec: &DocStepSpec<'_>) -> Value {
    let body = json!({
        "blobRewraps": [],
        "eventType": spec.event_type,
        "containerId": spec.target_cid,
        "containerManifestHash": spec.target_mh,
    });
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            organization_id: ORG_ID,
            object_kind: "document",
            object_id: DOC_ID,
            event_id: spec.event_id,
            event_type: spec.event_type,
            previous_manifest_hash: spec.prev_mh,
            dependency_manifest_hashes: spec.deps,
            body: &body,
            signed_at: spec.signed_at,
        },
        &actor.author,
    )
    .unwrap();
    let mut linked: Vec<String> = spec.linked_cids.iter().map(|s| (*s).to_owned()).collect();
    linked.sort();
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": DOC_ID,
        "organizationId": ORG_ID,
        "epoch": spec.epoch,
        "previousManifestHash": spec.prev_mh,
        "eventHash": signed.event_hash,
        "linkedContainerIds": linked,
    }))
    .unwrap();
    json!({
        "event": {
            "body": body,
            "event": signed.event,
            "eventHash": signed.event_hash,
        },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    })
}

fn run_projection_step(
    actor: &TestActor,
    batch_resp: &Value,
) -> (Result<Value, SyncError>, Option<AccessManifestCheckpoint>) {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_775_520_000_000).unwrap();
    let mut exec = DefaultSyncLaneExecutor::new(
        actor.author.clone(),
        actor.caller_keys.clone(),
        "documents",
        1,
    );
    let _ = exec.register_trusted_signer_key(
        WriterKeyIdentity::new(USER_ID, DEV_ID, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    );
    let mut rng = TestRng(0xA5);
    let mut held = HeldProjectionCitations::default();
    let mut warmed = StringSet::new();
    let mut step = FetchVerifiedProjectionStep::document(DOC_ID);
    let mut deps = sec_deps(&mut exec, &mut conn, None, &mut rng, &mut held);
    let req = step.step(&mut deps, None, &mut warmed).unwrap();
    assert!(matches!(req, SyncStepProgress::NeedHttp(_)));

    let resp = HttpResponse {
        status: 200,
        headers: Vec::new(),
        body: serde_json::to_vec(batch_resp).unwrap(),
    };
    let result = match step.step(&mut deps, Some(Ok(resp)), &mut warmed) {
        Ok(SyncStepProgress::Done(v)) => Ok(v),
        Ok(SyncStepProgress::NeedHttp(_)) => {
            panic!("unexpected follow-up HTTP request during self-contained projection verify")
        }
        Err(err) => Err(err),
    };
    let cp = get_access_manifest_checkpoint(&mut conn, "document", ORG_ID, DOC_ID).unwrap();
    (result, cp)
}

#[test]
fn verify_document_writer_projection_enforces_multi_step_chain_floors_and_refuses_tampering() {
    let actor = TestActor::new(81, ORG_ID, USER_ID, DEV_ID);
    let mut rng = TestRng(0x81);
    let seq = build_stale_ancestor_repair_sequence(&mut rng, &actor, ORG_ID, DOC_ID, false);
    let held = HeldProjectionCitations::default();
    // doc_batches[1] serves [root_v2, mid_v2, leaf] with root_v1 & mid_v1 in history;
    // leaf's parentManifestHash is older still, so only cross-manifest lineage floors
    // forbid a successor document manifest from regressing ctr-mid back to mid_v1.
    let decoded =
        decode_document_writer_projections_batch(&seq.doc_batches[1], &[DOC_ID.to_owned()], &held)
            .unwrap();
    let base_proj = extract_document_projection_item(decoded.results, DOC_ID).unwrap();

    let path = base_proj["authorizingContainerPaths"][0]["path"]
        .as_array()
        .unwrap();
    let root_v2_mh = path[0]["manifestHash"].as_str().unwrap().to_owned();
    let mid_v2_mh = path[1]["manifestHash"].as_str().unwrap().to_owned();
    let mid_id = path[1]["state"]["containerId"].as_str().unwrap().to_owned();
    let leaf_mh = path[2]["manifestHash"].as_str().unwrap().to_owned();
    let leaf_id = path[2]["state"]["containerId"].as_str().unwrap().to_owned();
    let mid_v1_mh =
        base_proj["authorizingContainerPaths"][0]["containerKeks"][1]["containerManifestHistory"]
            [0]["manifestHash"]
            .as_str()
            .unwrap()
            .to_owned();
    assert_ne!(mid_v1_mh, mid_v2_mh);

    let deps_with_mid_v2 = vec![root_v2_mh.clone(), mid_v2_mh.clone(), leaf_mh.clone()];
    let deps_with_mid_v1 = vec![root_v2_mh, mid_v1_mh.clone(), leaf_mh.clone()];

    // v1 comes from the fixture (bound to contentKeyBundle.signedBundle); v2 links mid_v2
    // (establishing the ctr-mid >= mid_v2 lineage floor); v3 unlinks mid cleanly.
    let doc_v1 = base_proj["documentManifest"].clone();
    let v1_mh = doc_v1["manifestHash"].as_str().unwrap().to_owned();
    let doc_v2 = sign_doc_step(
        &mut rng,
        &actor,
        &DocStepSpec {
            event_id: "evt-chain-v2",
            event_type: "document.link",
            epoch: 2,
            prev_mh: Some(&v1_mh),
            target_cid: &mid_id,
            target_mh: &mid_v2_mh,
            deps: &deps_with_mid_v2,
            linked_cids: &[&leaf_id, &mid_id],
            signed_at: "2026-04-07T00:00:11.000Z",
        },
    );
    let v2_mh = doc_v2["manifestHash"].as_str().unwrap().to_owned();
    let doc_v3 = sign_doc_step(
        &mut rng,
        &actor,
        &DocStepSpec {
            event_id: "evt-chain-v3",
            event_type: "document.unlink",
            epoch: 3,
            prev_mh: Some(&v2_mh),
            target_cid: &mid_id,
            target_mh: &mid_v2_mh,
            deps: &deps_with_mid_v2,
            linked_cids: &[&leaf_id],
            signed_at: "2026-04-07T00:00:12.000Z",
        },
    );
    let v3_mh = doc_v3["manifestHash"].as_str().unwrap().to_owned();

    let with_chain_batch = |head: &Value, history: &[Value]| {
        let mut batch = seq.doc_batches[1].clone();
        let bundles = batch["bundles"].as_object_mut().unwrap();
        let head_mh = head["manifestHash"].as_str().unwrap().to_owned();
        let _ = bundles.insert(
            head_mh.clone(),
            to_served_access_manifest_bundle(head).unwrap(),
        );
        let mut hist_hashes = Vec::with_capacity(history.len());
        for b in history {
            let mh = b["manifestHash"].as_str().unwrap().to_owned();
            let _ = bundles.insert(mh.clone(), to_served_access_manifest_bundle(b).unwrap());
            hist_hashes.push(Value::String(mh));
        }
        let proj = &mut batch["results"][0]["projection"];
        proj["documentManifest"] = json!(head_mh);
        proj["documentManifestHistory"] = Value::Array(hist_hashes);
        proj["documentKekTargets"]["linkSetManifestHash"] = json!(head_mh);
        batch
    };

    // 1. Valid 3-step chain served newest-first [v2, v1] verifies and persists ONLY v3 head.
    let valid_batch = with_chain_batch(&doc_v3, &[doc_v2.clone(), doc_v1.clone()]);
    let (ok, cp) = run_projection_step(&actor, &valid_batch);
    ok.expect("valid 3-step document chain must verify");
    let cp = cp.expect("head checkpoint must be persisted");
    assert_eq!(cp.manifest_hash, v3_mh);
    assert_eq!(cp.epoch, 3);

    // 2. Cross-manifest lineage floor rollback: v2 established ctr-mid >= mid_v2; valid signed
    //    v3 regresses ctr-mid back to mid_v1. Must fail with KeyingVerificationCode::Rollback
    //    and leave no SQLite checkpoint persisted.
    let doc_v3_rollback = sign_doc_step(
        &mut rng,
        &actor,
        &DocStepSpec {
            event_id: "evt-chain-v3-rb",
            event_type: "document.unlink",
            epoch: 3,
            prev_mh: Some(&v2_mh),
            target_cid: &mid_id,
            target_mh: &mid_v1_mh,
            deps: &deps_with_mid_v1,
            linked_cids: &[&leaf_id],
            signed_at: "2026-04-07T00:00:12.000Z",
        },
    );
    let rb_batch = with_chain_batch(&doc_v3_rollback, &[doc_v2.clone(), doc_v1.clone()]);
    let (rb_res, rb_cp) = run_projection_step(&actor, &rb_batch);
    let rb_err = rb_res.expect_err("cross-manifest container lineage rollback must be refused");
    assert!(
        matches!(
            rb_err,
            SyncError::Keying(ref r)
                if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback)
        ),
        "expected KeyingVerificationCode::Rollback, got {rb_err:?}"
    );
    assert!(
        rb_cp.is_none(),
        "floor rollback refusal must not persist any checkpoint"
    );

    // 3. Tampered head, duplicate head, unreferenced history bundle, and missing predecessor
    //    must all be refused without persisting any intermediate checkpoint.
    let mut bad_head = doc_v3.clone();
    bad_head["manifestHash"] = json!("f".repeat(64));
    let extra_unreferenced = sign_doc_step(
        &mut rng,
        &actor,
        &DocStepSpec {
            event_id: "evt-extra-unref",
            event_type: "document.link",
            epoch: 1,
            prev_mh: None,
            target_cid: &leaf_id,
            target_mh: &leaf_mh,
            deps: &deps_with_mid_v2,
            linked_cids: &[&leaf_id],
            signed_at: "2026-04-07T00:00:15.000Z",
        },
    );

    let mut signers = crate::sync::WriterKeyMap::new();
    let _ = signers.insert(
        WriterKeyIdentity::new(USER_ID, DEV_ID, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    );
    let groups = StringMap::new();

    for (label, batch, needle) in [
        (
            "tampered head",
            with_chain_batch(&bad_head, &[doc_v2.clone(), doc_v1.clone()]),
            None,
        ),
        (
            "duplicate head in history",
            with_chain_batch(&doc_v3, &[doc_v3.clone(), doc_v2.clone(), doc_v1.clone()]),
            Some("repeats the current head"),
        ),
        (
            "unreferenced bundle in history",
            with_chain_batch(&doc_v3, &[doc_v2, doc_v1, extra_unreferenced]),
            Some("unreferenced bundle"),
        ),
        (
            "missing predecessor in history",
            with_chain_batch(&doc_v3, &[]),
            Some("missing predecessor"),
        ),
    ] {
        let decoded =
            decode_document_writer_projections_batch(&batch, &[DOC_ID.to_owned()], &held).unwrap();
        let proj = extract_document_projection_item(decoded.results, DOC_ID).unwrap();
        let direct_err = verify_document_writer_projection(
            crate::sync::mutations::projection_verify::DocumentProjectionWire::from_wire(&proj),
            &signers,
            &groups,
        )
        .expect_err(&format!("{label} must be refused directly"));
        if let Some(expected) = needle {
            assert!(
                direct_err.to_string().contains(expected),
                "{label}: expected error containing {expected:?}, got {direct_err}"
            );
        }
        let (step_res, step_cp) = run_projection_step(&actor, &batch);
        assert!(
            step_res.is_err(),
            "{label} must be refused by FetchVerifiedProjectionStep"
        );
        assert!(
            step_cp.is_none(),
            "{label} must not persist any document checkpoint"
        );
    }

    // Sanity check direct helper ordering on newest-first input.
    let ordered = cited_paths::collect_document_chain_genesis_first(
        cited_paths::CitedDocumentBundleRef::from_verified(&doc_v3),
        cited_paths::CitedDocumentBundleSlice::from_wire(&[doc_v3_rollback]),
    )
    .unwrap_err();
    assert!(ordered.to_string().contains("missing predecessor"));
}
