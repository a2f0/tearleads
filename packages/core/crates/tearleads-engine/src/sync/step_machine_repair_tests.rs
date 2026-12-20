//! Regression test for `DocumentSyncStepMachine` `InaccessiblePolicy::ServerDecides`
//! ancestor-repair termination on both initial pass and `409 descendant_rekeys_required`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::test_support::TestRng;

use super::document_sync_types::WriterKeyIdentity;
use super::executor::DefaultSyncLaneExecutor;
use super::projections_citations::HeldProjectionCitations;
use super::step_doc::DocumentSyncStepMachine;
use super::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress};
use super::step_machine_repair_fixture::{TestActor, build_stale_ancestor_repair_sequence};

fn json_resp(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

pub(super) fn seed_queued_doc(
    storage: &mut NativeSqliteConnection,
    local_id: &str,
    doc_id: &str,
    update_id: &str,
) {
    let doc = create_document_with_peer_id(77).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, "Hello through direct grant").unwrap();
    let update_bytes = export_updates_since(&doc, None).unwrap();
    upsert_document(
        storage,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(doc_id.to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: encode_version_vector(&doc),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    append_history_updates(
        storage,
        &[DocumentHistoryUpdate {
            id: format!("queued:{update_id}"),
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&update_bytes),
            created_at: "2026-04-07T00:00:00.000Z".to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: update_id.to_owned(),
                rekey_count: 0,
                partial: None,
            },
        }],
    )
    .unwrap();
}

#[test]
fn inaccessible_stale_ancestor_with_direct_grant_repairs_once_and_pushes() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_775_044_800_000).unwrap();
    let org_id = "11111111-2222-4333-8444-555555555555";
    let user_id = "44444444-5555-4666-8777-888888888888";
    let dev_id = "55555555-6666-4777-8888-999999999999";
    let doc_id = "33333333-4444-4555-8666-777777777777";
    let actor = TestActor::new(41, org_id, user_id, dev_id);
    let mut rng = TestRng(11);
    let seq = build_stale_ancestor_repair_sequence(&mut rng, &actor, org_id, doc_id, false);
    let stale_mid_id = seq.stale_mid_id;
    seed_queued_doc(
        &mut storage,
        "local-stale-anc",
        doc_id,
        "11111111-2222-4333-8444-555555555501",
    );

    let mut exec =
        DefaultSyncLaneExecutor::new(actor.author.clone(), actor.caller_keys, "documents", 77);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(user_id, dev_id, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    )
    .unwrap();
    let mut held = HeldProjectionCitations::default();
    let env = StepHttpEnv {
        api_origin: "https://api.example",
        bearer_token: Some("tok-1"),
        now_ms: 1_775_044_800_000,
        now_iso: "2026-04-07T00:00:05.000Z",
    };
    let mut machine = DocumentSyncStepMachine::new("documents", "local-stale-anc", doc_id);
    let mut incoming = None;
    let mut push_count = 0_u32;
    let mut stale_mid_fetches = 0_u32;
    let mut doc_fetches = 0_usize;
    let mut leaf_fetches = 0_usize;

    for step_idx in 0..24 {
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        > {
            exec: &mut exec,
            storage: &mut storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            env,
        };
        match machine.step(&mut deps, incoming.take()).unwrap() {
            SyncStepProgress::Done(()) => break,
            SyncStepProgress::NeedHttp(req) => {
                assert!(step_idx < 20, "ancestor repair looped unexpectedly");
                if req.url.ends_with("/documents/writer-projections/query") {
                    let batch = &seq.doc_batches[doc_fetches.min(seq.doc_batches.len() - 1)];
                    doc_fetches += 1;
                    incoming = Some(Ok(json_resp(200, batch)));
                } else if req.url.ends_with("/containers/writer-projections/query") {
                    let body: Value = serde_json::from_slice(&req.body).unwrap();
                    if body["containerIds"][0].as_str().unwrap() == stale_mid_id {
                        stale_mid_fetches += 1;
                        incoming = Some(Ok(json_resp(
                            403,
                            &json!({ "code": "forbidden", "error": "no access to ancestor" }),
                        )));
                    } else {
                        let batch = &seq.leaf_batches[leaf_fetches.min(seq.leaf_batches.len() - 1)];
                        leaf_fetches += 1;
                        incoming = Some(Ok(json_resp(200, batch)));
                    }
                } else if req.url.ends_with(&format!("/documents/{doc_id}/sync")) {
                    push_count += 1;
                    incoming = Some(Ok(if push_count == 1 {
                        json_resp(
                            409,
                            &json!({ "code": "document_sync_descendant_rekeys_required", "error": "rekey" }),
                        )
                    } else {
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        let ids: Vec<String> = body["outgoingUpdates"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|u| u["id"].as_str().unwrap().to_owned())
                            .collect();
                        json_resp(
                            200,
                            &json!({
                                "documentId": doc_id, "commitLsn": "0/0", "commitLsnMode": "untracked",
                                "acceptedOutgoingUpdateIds": ids, "contentKeyBundles": [], "updates": [],
                                "pullPage": { "hasMore": false, "nextCursor": Value::Null, "throughUpdateCount": 0, "throughUpdateId": Value::Null },
                            }),
                        )
                    }));
                } else {
                    panic!("unexpected HTTP request: {}", req.url);
                }
            }
        }
    }
    assert_eq!(
        push_count, 2,
        "must push once before 409 and once after 409 repair"
    );
    assert_eq!(
        stale_mid_fetches, 2,
        "must attempt inaccessible ancestor repair once per phase"
    );
}

#[test]
fn stale_content_key_bundle_refused_when_ancestor_remains_stale_after_server_decides() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_775_044_800_000).unwrap();
    let org_id = "11111111-2222-4333-8444-555555555555";
    let user_id = "44444444-5555-4666-8777-888888888888";
    let dev_id = "55555555-6666-4777-8888-999999999999";
    let doc_id = "33333333-4444-4555-8666-777777777777";
    let actor = TestActor::new(42, org_id, user_id, dev_id);
    let mut rng = TestRng(12);
    let seq = build_stale_ancestor_repair_sequence(&mut rng, &actor, org_id, doc_id, true);
    let stale_mid_id = seq.stale_mid_id;
    seed_queued_doc(
        &mut storage,
        "local-stale-heal-refused",
        doc_id,
        "11111111-2222-4333-8444-555555555502",
    );

    let mut exec =
        DefaultSyncLaneExecutor::new(actor.author.clone(), actor.caller_keys, "documents", 77);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(user_id, dev_id, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    )
    .unwrap();
    let mut held = HeldProjectionCitations::default();
    let env = StepHttpEnv {
        api_origin: "https://api.example",
        bearer_token: Some("tok-1"),
        now_ms: 1_775_044_800_000,
        now_iso: "2026-04-07T00:00:05.000Z",
    };
    let mut machine = DocumentSyncStepMachine::new("documents", "local-stale-heal-refused", doc_id);
    let mut incoming = None;
    let mut err_msg = None;
    let mut doc_fetches = 0_usize;

    for _ in 0..16 {
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        > {
            exec: &mut exec,
            storage: &mut storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            env,
        };
        match machine.step(&mut deps, incoming.take()) {
            Ok(SyncStepProgress::Done(())) => panic!("must refuse healing onto stale ancestor KEK"),
            Ok(SyncStepProgress::NeedHttp(req)) => {
                if req.url.ends_with("/documents/writer-projections/query") {
                    let batch = &seq.doc_batches[doc_fetches.min(seq.doc_batches.len() - 1)];
                    doc_fetches += 1;
                    incoming = Some(Ok(json_resp(200, batch)));
                } else if req.url.ends_with("/containers/writer-projections/query") {
                    let body: Value = serde_json::from_slice(&req.body).unwrap();
                    if body["containerIds"][0].as_str().unwrap() == stale_mid_id {
                        incoming = Some(Ok(json_resp(
                            403,
                            &json!({ "code": "forbidden", "error": "no access to ancestor" }),
                        )));
                    } else {
                        incoming = Some(Ok(json_resp(200, &seq.leaf_batches[0])));
                    }
                } else {
                    panic!(
                        "unexpected HTTP request before stale-heal refusal: {}",
                        req.url
                    );
                }
            }
            Err(err) => {
                err_msg = Some(err.to_string());
                break;
            }
        }
    }
    let msg = err_msg.expect("expected stale-heal refusal error");
    assert!(
        msg.contains("cannot heal document content-key bundle while container")
            && msg.contains("has a stale KEK path"),
        "unexpected error: {msg}"
    );
}
