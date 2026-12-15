#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, get_access_manifest_checkpoint,
};
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, ContainerMutationAuthor, derive_container_manifest_from_state,
    derive_document_link_set_manifest_from_state, sign_access_event,
};
use tearleads_engine::sync::projections::VerifiedDocumentManifestSummary;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::online_sync_docs::{PullVerifiedDocumentInput, verify_document_manifest_chain};
use crate::online_sync_keys::SyncKeyContext;
use crate::online_sync_mock_crypto::{CryptoFixture, NOW, ORG_PERSONAL, USER_ID, build_container};
use crate::online_sync_wire::manifest_path_entry;

struct NoopHttp;

impl HttpPort for NoopHttp {
    fn send(&mut self, _request: &HttpRequest) -> Result<HttpResponse, PortError> {
        Err(PortError::Io(
            "unexpected HTTP call in unit test".to_owned(),
        ))
    }
}

struct SignedDocStep<'a> {
    doc_id: &'a str,
    event_id: &'a str,
    event_type: &'a str,
    epoch: u64,
    prev_mh: Option<&'a str>,
    target_cid: &'a str,
    target_mh: &'a str,
    deps: &'a [&'a str],
    linked_cids: &'a [&'a str],
}

fn build_signed_doc_step(author: &ContainerMutationAuthor, step: &SignedDocStep<'_>) -> Value {
    let mut rng = NativeRng;
    let body = json!({
        "eventType": step.event_type,
        "containerId": step.target_cid,
        "containerManifestHash": step.target_mh,
        "blobRewraps": [],
    });
    let deps_owned: Vec<String> = step.deps.iter().map(|s| (*s).to_owned()).collect();
    let signed = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: step.doc_id,
            organization_id: ORG_PERSONAL,
            event_type: step.event_type,
            previous_manifest_hash: step.prev_mh,
            dependency_manifest_hashes: &deps_owned,
            body: &body,
            event_id: step.event_id,
            signed_at: NOW,
        },
        author,
    )
    .unwrap();
    let state = json!({
        "version": 1,
        "documentId": step.doc_id,
        "organizationId": ORG_PERSONAL,
        "epoch": step.epoch,
        "previousManifestHash": step.prev_mh,
        "eventHash": signed.event_hash,
        "linkedContainerIds": step.linked_cids,
    });
    let derived = derive_document_link_set_manifest_from_state(&state).unwrap();
    json!({
        "event": { "event": signed.event, "body": body },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    })
}

fn run_chain_verify(
    fx: &CryptoFixture,
    doc_id: &str,
    head: &Value,
    history: &[Value],
    verified_paths: &[Vec<Value>],
) -> (
    Result<VerifiedDocumentManifestSummary, CliError>,
    Option<AccessManifestCheckpoint>,
) {
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.root_sign_fp,
        1_775_044_800_000,
    )
    .unwrap();
    let mut keys = SyncKeyContext::default();
    let signer_device_id = fx.device_signer_id().unwrap();
    let _ = keys.writer_public_keys.insert(
        WriterKeyIdentity::new(USER_ID, &signer_device_id, &fx.dev_sign_fp),
        fx.dev_sign_pk.clone(),
    );
    let mut http = NoopHttp;
    let clock = NativeClock;
    let mut client = SyncHttpClient::new("https://api.example.test", &mut http, &clock).unwrap();
    let empty_obj = json!({});
    let input = PullVerifiedDocumentInput {
        app_kind: "note",
        local_id: "loc-chain",
        document_id: doc_id,
        organization_id: ORG_PERSONAL,
        primary_container_id: "ctr-health",
        own_peer_id: 1,
        doc_manifest: head,
        doc_manifest_history: history,
        doc_kek_targets: &empty_obj,
        content_key_bundle: &empty_obj,
        doc_projection: &empty_obj,
        verified_paths,
        materialize: false,
        now_iso: NOW,
    };
    let result = verify_document_manifest_chain(&mut keys, store.db_mut(), &mut client, &input);
    let cp =
        get_access_manifest_checkpoint(store.db_mut(), "document", ORG_PERSONAL, doc_id).unwrap();
    (result, cp)
}

#[test]
fn verify_document_manifest_chain_verifies_multi_step_history_checkpoints_head_only_and_enforces_floors()
 {
    let doc_id = "doc-chain-1";
    let fx = CryptoFixture::from_entropy(0x41).unwrap();
    let author = ContainerMutationAuthor {
        organization_id: ORG_PERSONAL.to_owned(),
        signer_user_id: USER_ID.to_owned(),
        signer_device_id: fx.device_signer_id().unwrap(),
        signer_public_key: fx.dev_sign_pk.clone(),
        signer_secret_key: Zeroizing::new(fx.dev_sign_sk.clone()),
    };

    let ctr_root = build_container(&fx, "ctr-root", ORG_PERSONAL, None, 0x61, "Root").unwrap();
    let ctr_fam_v1 = build_container(
        &fx,
        "ctr-fam",
        ORG_PERSONAL,
        Some(&ctr_root),
        0x62,
        "Family",
    )
    .unwrap();
    let mut fam_v2_state = ctr_fam_v1.bundle["state"].clone();
    fam_v2_state["epoch"] = json!(2);
    fam_v2_state["previousManifestHash"] = json!(ctr_fam_v1.manifest_hash);
    fam_v2_state["eventHash"] = json!("e".repeat(64));
    let fam_v2 = derive_container_manifest_from_state(&fam_v2_state).unwrap();
    let fam_v2_bundle = json!({ "manifestHash": fam_v2.manifest_hash, "state": fam_v2.state });
    // ctr-health pins fam_v1 as parentManifestHash so only chain floors forbid regressing to fam_v1.
    let ctr_health = build_container(
        &fx,
        "ctr-health",
        ORG_PERSONAL,
        Some(&ctr_fam_v1),
        0x63,
        "Health",
    )
    .unwrap();
    let ctr_other = build_container(
        &fx,
        "ctr-other",
        ORG_PERSONAL,
        Some(&ctr_root),
        0x64,
        "Other",
    )
    .unwrap();

    let root_e = manifest_path_entry(&ctr_root.bundle);
    let fam_v1_e = manifest_path_entry(&ctr_fam_v1.bundle);
    let fam_v2_e = manifest_path_entry(&fam_v2_bundle);
    let health_e = manifest_path_entry(&ctr_health.bundle);
    let other_e = manifest_path_entry(&ctr_other.bundle);
    let verified_paths = vec![
        vec![root_e.clone(), fam_v2_e, health_e.clone()],
        vec![root_e.clone(), fam_v1_e, health_e],
        vec![root_e, other_e],
    ];

    let doc_m1 = build_signed_doc_step(
        &author,
        &SignedDocStep {
            doc_id,
            event_id: "ev-doc-1",
            event_type: "document.link",
            epoch: 1,
            prev_mh: None,
            target_cid: "ctr-health",
            target_mh: &ctr_health.manifest_hash,
            deps: &[
                &ctr_root.manifest_hash,
                &fam_v2.manifest_hash,
                &ctr_health.manifest_hash,
            ],
            linked_cids: &["ctr-health"],
        },
    );
    let m1_mh = doc_m1["manifestHash"].as_str().unwrap();

    let doc_m2 = build_signed_doc_step(
        &author,
        &SignedDocStep {
            doc_id,
            event_id: "ev-doc-2",
            event_type: "document.link",
            epoch: 2,
            prev_mh: Some(m1_mh),
            target_cid: "ctr-other",
            target_mh: &ctr_other.manifest_hash,
            deps: &[
                &ctr_root.manifest_hash,
                &fam_v2.manifest_hash,
                &ctr_health.manifest_hash,
                &ctr_other.manifest_hash,
            ],
            linked_cids: &["ctr-health", "ctr-other"],
        },
    );
    let m2_mh = doc_m2["manifestHash"].as_str().unwrap();

    let doc_m3 = build_signed_doc_step(
        &author,
        &SignedDocStep {
            doc_id,
            event_id: "ev-doc-3",
            event_type: "document.unlink",
            epoch: 3,
            prev_mh: Some(m2_mh),
            target_cid: "ctr-other",
            target_mh: &ctr_other.manifest_hash,
            deps: &[
                &ctr_root.manifest_hash,
                &fam_v2.manifest_hash,
                &ctr_health.manifest_hash,
                &ctr_other.manifest_hash,
            ],
            linked_cids: &["ctr-health"],
        },
    );
    let m3_mh = doc_m3["manifestHash"].as_str().unwrap();

    // 1. Wire newest-first history [doc_m2, doc_m1] verifies genesis-first with
    //    authorizing_paths on non-genesis steps and persists only the epoch-3 head.
    let (ok, cp) = run_chain_verify(
        &fx,
        doc_id,
        &doc_m3,
        &[doc_m2.clone(), doc_m1.clone()],
        &verified_paths,
    );
    let summary = ok.expect("multi-step document chain must verify");
    assert_eq!(summary.manifest_hash, m3_mh);
    assert_eq!(summary.epoch, 3);
    let cp = cp.expect("head checkpoint must be persisted");
    assert_eq!(cp.manifest_hash, m3_mh);
    assert_eq!(cp.epoch, 3);

    // 2. When head verification fails, verified predecessor doc_m1 is NOT checkpointed.
    let mut doc_m2_bad = doc_m2;
    doc_m2_bad["manifestHash"] = json!("f".repeat(64));
    let (bad_res, bad_cp) = run_chain_verify(
        &fx,
        doc_id,
        &doc_m2_bad,
        std::slice::from_ref(&doc_m1),
        &verified_paths,
    );
    assert!(bad_res.is_err(), "tampered head must be refused");
    assert!(
        bad_cp.is_none(),
        "failed chain must not persist intermediate checkpoint"
    );

    // 3. Accumulated lineage floor from doc_m1 (fam_v2) refuses a valid non-genesis
    //    doc_m2 that regresses ctr-fam back to fam_v1, leaving no checkpoint persisted.
    let doc_m2_rollback = build_signed_doc_step(
        &author,
        &SignedDocStep {
            doc_id,
            event_id: "ev-doc-2-rb",
            event_type: "document.link",
            epoch: 2,
            prev_mh: Some(m1_mh),
            target_cid: "ctr-other",
            target_mh: &ctr_other.manifest_hash,
            deps: &[
                &ctr_root.manifest_hash,
                &ctr_fam_v1.manifest_hash,
                &ctr_health.manifest_hash,
                &ctr_other.manifest_hash,
            ],
            linked_cids: &["ctr-health", "ctr-other"],
        },
    );
    let (rb_res, rb_cp) =
        run_chain_verify(&fx, doc_id, &doc_m2_rollback, &[doc_m1], &verified_paths);
    let rb_err = rb_res.expect_err("floor rollback across chain must be refused");
    assert!(
        rb_err.to_string().contains("Rollback"),
        "expected Rollback refusal, got {rb_err}"
    );
    assert!(
        rb_cp.is_none(),
        "rollback refusal must not persist intermediate checkpoint"
    );
}
