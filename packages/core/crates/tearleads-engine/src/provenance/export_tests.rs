//! Scripted-HTTP end-to-end test for [`ExportProvenanceBundleStepMachine`]
//! covering `FetchProjection -> FetchDekLog (paginated, empty epoch 1 -> epoch 2)
//! -> PullUpdates (paginated, relayed PeerClaim author) -> FetchUserIdentity ->
//! FetchDeviceStates (paginated + stall refusal) -> FetchCheckpoint ->
//! FetchInclusion -> self-verified .tlproof v1`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_core::encode_lower_hex;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::provenance::parse_provenance_bundle;
use tearleads_core::transparency::rfc6962_create_inclusion_proof;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::export::{ExportProvenanceBundleParams, ExportProvenanceBundleStepMachine};
use super::export_bundle::{
    CollectedProjectionArtifacts, encode_log_id_segment, ingest_dek_log_page,
};
use super::export_bundle::{ExportWork, PendingUserIdentity};
use super::export_http::ingest_device_states_page;
use super::export_policy::{
    MAX_POLICY_PREP_ATTEMPTS, PendingPolicySource, advance_policy_history_step,
    ingest_policy_history_page,
};
use super::export_test_fixture::{
    BOB_ID, ExportTestWorld, NOW_ISO, NOW_MS, WIT_TS, build_export_test_world,
};
use super::test_fixture::{ALICE_ID, API_ORIGIN, DOC_ID, LOG_ID, ORG_ID};
use super::verify::verify_provenance_bundle_offline;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::document_sync_wire::WriterKeyIdentity;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress};
use crate::test_support::TestRng;

fn serve_scripted_request(world: &ExportTestWorld, path: &str, req_body: &[u8]) -> Value {
    let encoded_log = encode_log_id_segment(LOG_ID);
    if path == "/documents/writer-projections/query" {
        world.proj_batch.clone()
    } else if path == format!("/documents/{DOC_ID}/dek-log") {
        json!({
            "documentId": DOC_ID,
            "epochs": [{ "contentKeyEpoch": 1, "signedBundle": world.ckb1_signed_bundle }],
            "hasMore": true,
        })
    } else if path == format!("/documents/{DOC_ID}/dek-log?afterKeyEpoch=1") {
        json!({
            "documentId": DOC_ID,
            "epochs": [{ "contentKeyEpoch": 2, "signedBundle": world.ckb2_signed_bundle }],
            "hasMore": false,
        })
    } else if path == format!("/documents/{DOC_ID}/sync") {
        let body: Value = serde_json::from_slice(req_body).unwrap();
        if body.get("pullCursor").and_then(Value::as_str) == Some("cur-2") {
            json!({
                "updates": [world.u2_wire],
                "pullPage": { "hasMore": false, "nextCursor": Value::Null },
            })
        } else {
            json!({
                "updates": [world.u1_wire],
                "pullPage": { "hasMore": true, "nextCursor": "cur-2" },
            })
        }
    } else if path == "/principals/history?grant=grant-org-1&afterVersion=0" {
        json!({
            "currentState": world.org_policy_v1,
            "previousStates": [],
            "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
        })
    } else if path == "/principals/history?grant=grant-grp-1&afterVersion=0" {
        json!({
            "currentState": world.grp_policy_v2,
            "previousStates": [{ "state": world.grp_policy_v1 }],
            "historyPage": { "afterVersion": 0, "nextAfterVersion": 1 },
        })
    } else if path == "/principals/history?grant=grant-grp-1&afterVersion=1" {
        json!({
            "currentState": world.grp_policy_v2,
            "previousStates": [],
            "historyPage": { "afterVersion": 1, "nextAfterVersion": Value::Null },
        })
    } else if path == format!("/auth/user-identity/{ALICE_ID}") {
        json!({
            "userId": ALICE_ID,
            "signingPublicKey": encode_canonical_base64(&world.alice.root_pub),
            "encapsulationPublicKey": encode_canonical_base64(&world.alice.rec_pub),
            "rootIdentityPop": serde_json::from_str::<Value>(&world.alice.pop_json).unwrap(),
        })
    } else if path == format!("/auth/user-identity/{BOB_ID}") {
        json!({
            "userId": BOB_ID,
            "signingPublicKey": encode_canonical_base64(&world.bob.root_pub),
            "encapsulationPublicKey": encode_canonical_base64(&world.bob.rec_pub),
            "rootIdentityPop": serde_json::from_str::<Value>(&world.bob.pop_json).unwrap(),
        })
    } else if path == format!("/auth/device-states/{ALICE_ID}") {
        json!({
            "head": { "version": 2 },
            "links": [serde_json::from_str::<Value>(&world.alice.links[0]).unwrap()],
        })
    } else if path == format!("/auth/device-states/{ALICE_ID}?afterVersion=1") {
        json!({
            "head": { "version": 2 },
            "links": [serde_json::from_str::<Value>(&world.alice.links[1]).unwrap()],
        })
    } else if path == format!("/auth/device-states/{BOB_ID}") {
        json!({
            "head": { "version": 1 },
            "links": [serde_json::from_str::<Value>(&world.bob.links[0]).unwrap()],
        })
    } else if path == format!("/transparency/logs/{encoded_log}/checkpoint") {
        json!({ "signedCheckpoint": world.cp_wire, "witnessedCheckpoint": world.cp_wire })
    } else if let Some(q) = path.strip_prefix(&format!(
        "/transparency/logs/{encoded_log}/proofs/inclusion?"
    )) {
        let lh = q
            .split('&')
            .find_map(|p| p.strip_prefix("leafHash="))
            .unwrap();
        let idx = *world
            .hash_to_idx
            .get(lh)
            .unwrap_or_else(|| panic!("unknown leafHash requested: {lh}"));
        let audit_path: Vec<String> =
            rfc6962_create_inclusion_proof(&world.leaf_hashes, idx as u64)
                .unwrap()
                .iter()
                .map(|h| encode_lower_hex(h))
                .collect();
        json!({ "leafHash": lh, "leafIndex": idx as u64, "auditPath": audit_path })
    } else {
        panic!("unexpected HTTP path: {path}");
    }
}

#[test]
fn export_step_machine_paginates_dek_log_updates_and_harvests_relayed_peer_claim_author() {
    let mut rng = TestRng(0x41);
    let world = build_export_test_world(&mut rng);

    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, i64::try_from(NOW_MS).unwrap()).unwrap();
    pin_principal_policy_owner(
        &mut conn,
        "group",
        &world.grp_policy_ref.principal_id,
        ORG_ID,
    )
    .unwrap();
    let mut user_sks = StringMap::new();
    user_sks.insert(
        world.alice.enc_fp.clone(),
        Zeroizing::new(world.alice.enc_sec.clone()),
    );
    let mut exec = DefaultSyncLaneExecutor::new(
        world.author.clone(),
        CallerUnwrapKeys {
            user_secret_keys_by_fingerprint: user_sks,
            group_secret_keys_by_epoch_id: StringMap::new(),
        },
        "documents",
        1,
    );
    let _ = exec.register_trusted_signer_key(
        WriterKeyIdentity::new(ALICE_ID, &world.alice.dev_signer_id, &world.alice.dev_fp),
        world.alice.dev_pub.clone(),
    );
    exec.register_group_policy(world.grp_policy_ref.clone());
    exec.set_transparency_manifest(Some(world.manifest.clone()));

    let mut held = HeldProjectionCitations::default();
    let mut machine = ExportProvenanceBundleStepMachine::new(ExportProvenanceBundleParams {
        document_id: DOC_ID.to_owned(),
        trust_manifest_json: None,
    });
    let mut seen_urls = Vec::new();
    let mut sent_policy_202 = false;
    let mut incoming = None;
    let done_val = loop {
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        > {
            exec: &mut exec,
            storage: &mut conn,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            editing_sessions: None,
            env: StepHttpEnv {
                api_origin: API_ORIGIN,
                bearer_token: Some("tok-export"),
                now_ms: NOW_MS,
                now_iso: NOW_ISO,
            },
        };
        match machine.step(&mut deps, incoming.take()).unwrap() {
            SyncStepProgress::Done(val) => break val,
            SyncStepProgress::NeedHttp(req) => {
                let path = req
                    .url
                    .strip_prefix(API_ORIGIN)
                    .unwrap_or(&req.url)
                    .to_owned();
                seen_urls.push(path.clone());
                if path == "/principals/history?grant=grant-grp-1&afterVersion=0"
                    && !sent_policy_202
                {
                    sent_policy_202 = true;
                    incoming = Some(Ok(HttpResponse {
                        status: 202,
                        headers: Vec::new(),
                        body: serde_json::to_vec(&json!({
                            "code": "principal_history_preparation_pending",
                            "committed": false,
                            "progressToken": "tok-prep-1",
                        }))
                        .unwrap(),
                    }));
                    continue;
                }
                let body_val = serve_scripted_request(&world, &path, &req.body);
                incoming = Some(Ok(HttpResponse {
                    status: 200,
                    headers: Vec::new(),
                    body: serde_json::to_vec(&body_val).unwrap(),
                }));
            }
        }
    };

    assert_eq!(done_val["status"].as_str(), Some("exported"));
    assert_eq!(
        seen_urls
            .iter()
            .filter(|u| u.as_str() == "/principals/history?grant=grant-grp-1&afterVersion=0")
            .count(),
        2,
        "202 retry must re-issue the byte-identical GET /principals/history request"
    );
    assert!(
        !seen_urls.iter().any(|u| u.contains("progressToken")),
        "GET /principals/history must never append unknown progressToken query param"
    );
    assert!(
        seen_urls
            .iter()
            .any(|u| u.ends_with("/dek-log?afterKeyEpoch=1"))
    );
    assert!(
        seen_urls
            .iter()
            .any(|u| u == "/principals/history?grant=grant-org-1&afterVersion=0")
    );
    assert!(
        seen_urls
            .iter()
            .any(|u| u == "/principals/history?grant=grant-grp-1&afterVersion=0")
    );
    assert!(
        seen_urls
            .iter()
            .any(|u| u == "/principals/history?grant=grant-grp-1&afterVersion=1")
    );
    assert!(
        seen_urls
            .iter()
            .any(|u| u.ends_with(&format!("/auth/user-identity/{BOB_ID}")))
    );
    assert!(
        seen_urls
            .iter()
            .any(|u| u.ends_with(&format!("/auth/device-states/{ALICE_ID}?afterVersion=1")))
    );

    let bundle_json = done_val["bundleJson"].as_str().unwrap();
    let bundle = parse_provenance_bundle(bundle_json).unwrap();
    assert_eq!(bundle.content_key_bundles.len(), 2);
    assert_eq!(bundle.principal_policies.len(), 2);
    assert!(
        bundle
            .principal_policies
            .iter()
            .any(|p| p.principal_type == ManagedPrincipalKind::Group && p.state_chain.len() == 2)
    );
    assert_eq!(bundle.user_identities.len(), 2);

    let report = verify_provenance_bundle_offline(
        bundle_json,
        Some(&world.manifest_json),
        Some(WIT_TS + 5),
        false,
    )
    .unwrap();
    assert!(!report.used_embedded_trust_manifest);
    assert_eq!(report.updates.len(), 2);
    assert!(
        report
            .spans
            .iter()
            .any(|s| s.author_user_id == BOB_ID && s.authority_kind.as_str() == "relayed"),
        "expected relayed span attributed to Bob, got: {:?}",
        report.spans
    );
}

#[test]
fn export_rejects_stalled_device_states_and_dek_log_pagination() {
    let mut work = ExportWork {
        doc_projection: Value::Null,
        proj: CollectedProjectionArtifacts {
            organization_id: ORG_ID.to_owned(),
            container_manifests: Vec::new(),
            document_manifests: Vec::new(),
            content_key_bundles_by_epoch: BTreeMap::new(),
            principal_policies: Vec::new(),
            cited_user_ids: BTreeSet::new(),
        },
        expected_ls: String::new(),
        expected_th: String::new(),
        current_epoch: 1,
        current_commitment: String::new(),
        deks: BTreeMap::new(),
        raw_updates: Vec::new(),
        seen_cursors: BTreeSet::new(),
        pending_policy_sources: VecDeque::new(),
        active_policy: None,
        pending_users: VecDeque::new(),
        active_user: Some(PendingUserIdentity {
            user_id: ALICE_ID.to_owned(),
            root_signing_public_key: String::new(),
            root_recovery_public_key: String::new(),
            root_identity_pop_json: String::new(),
            device_state_chain: Vec::new(),
            next_after_version: Some(2),
            pages_fetched: 0,
        }),
        identities: Vec::new(),
        updates: Vec::new(),
        pending_checkpoint_logs: VecDeque::new(),
        active_checkpoint_log: None,
        witnessed_by_log: BTreeMap::new(),
        pending_inclusions: VecDeque::new(),
        active_inclusion: None,
        inclusions_by_log: BTreeMap::new(),
    };
    let stalled_resp = json!({
        "head": { "version": 3 },
        "links": [{ "state": { "version": 2 } }],
    });
    assert!(ingest_device_states_page(&mut work, &stalled_resp).is_err());

    work.active_user.as_mut().unwrap().next_after_version = None;
    let empty_resp = json!({ "head": { "version": 2 }, "links": [] });
    assert!(ingest_device_states_page(&mut work, &empty_resp).is_err());

    let mut last_ep = 1_u32;
    let mut out = BTreeMap::new();
    let mut cited = BTreeSet::new();
    let empty_dek = json!({ "documentId": DOC_ID, "epochs": [], "hasMore": true });
    assert!(ingest_dek_log_page(DOC_ID, &mut last_ep, &empty_dek, &mut out, &mut cited).is_err());
    let non_inc = json!({
        "documentId": DOC_ID,
        "epochs": [{ "contentKeyEpoch": 1, "signedBundle": { "contentKeyEpoch": 1 } }],
        "hasMore": false,
    });
    assert!(ingest_dek_log_page(DOC_ID, &mut last_ep, &non_inc, &mut out, &mut cited).is_err());

    let mut pol_src = PendingPolicySource {
        organization_id: ORG_ID.to_owned(),
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: ORG_ID.to_owned(),
        grant: "grant-org-1".to_owned(),
        after_version: 2,
        pages_fetched: 0,
        prep_attempts: 0,
        states_by_version: BTreeMap::new(),
    };
    let stalled_pol = json!({
        "previousStates": [],
        "currentState": { "version": 2, "signerUserId": ALICE_ID },
        "historyPage": { "afterVersion": 2, "nextAfterVersion": 2 },
    });
    assert!(ingest_policy_history_page(&mut pol_src, &stalled_pol, &mut cited).is_err());

    work.pending_policy_sources.push_back(PendingPolicySource {
        organization_id: ORG_ID.to_owned(),
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: ORG_ID.to_owned(),
        grant: "grant-org-1".to_owned(),
        after_version: 0,
        pages_fetched: 0,
        prep_attempts: 0,
        states_by_version: BTreeMap::new(),
    });
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, i64::try_from(NOW_MS).unwrap()).unwrap();
    let mut exec = DefaultSyncLaneExecutor::new(
        ContainerMutationAuthor {
            organization_id: ORG_ID.to_owned(),
            signer_user_id: ALICE_ID.to_owned(),
            signer_device_id: "root".to_owned(),
            signer_public_key: Vec::new(),
            signer_secret_key: Zeroizing::new(Vec::new()),
        },
        CallerUnwrapKeys {
            user_secret_keys_by_fingerprint: StringMap::new(),
            group_secret_keys_by_epoch_id: StringMap::new(),
        },
        "documents",
        1,
    );
    let mut held = HeldProjectionCitations::default();
    let mut rng = TestRng(0x41);
    let crypto = PureRustBulkCrypto;
    let deps =
        StepRuntimeDeps::<ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>> {
            exec: &mut exec,
            storage: &mut db,
            blob_store: None,
            crypto: &crypto,
            rng: &mut rng,
            held_citations: &mut held,
            editing_sessions: None,
            env: StepHttpEnv {
                api_origin: API_ORIGIN,
                bearer_token: Some("tok-1"),
                now_ms: NOW_MS,
                now_iso: NOW_ISO,
            },
        };
    let expected_url = format!("{API_ORIGIN}/principals/history?grant=grant-org-1&afterVersion=0");
    for attempt in 1..=MAX_POLICY_PREP_ATTEMPTS {
        let req = advance_policy_history_step(&deps, &mut work, None)
            .unwrap()
            .expect("expected identical GET /principals/history request");
        assert_eq!(req.url, expected_url);
        let resp = HttpResponse {
            status: 202,
            headers: vec![HttpHeader {
                name: "Retry-After".to_owned(),
                value: "2".to_owned(),
            }],
            body: serde_json::to_vec(&json!({
                "code": "principal_history_preparation_pending",
                "committed": false,
                "progressToken": "tok-prep-last",
            }))
            .unwrap(),
        };
        let step_res = advance_policy_history_step(&deps, &mut work, Some(Ok(resp)));
        if attempt < MAX_POLICY_PREP_ATTEMPTS {
            assert!(step_res.unwrap().is_none());
        } else {
            let err = step_res.unwrap_err();
            assert!(
                matches!(
                    err,
                    SyncError::PreparationExhausted(ref ex)
                        if ex.attempts == MAX_POLICY_PREP_ATTEMPTS
                            && ex.progress_token.as_deref() == Some("tok-prep-last")
                            && ex.retry_after_ms == Some(2_000)
                ),
                "expected PreparationExhausted on attempt {MAX_POLICY_PREP_ATTEMPTS}, got {err:?}"
            );
        }
    }
}
