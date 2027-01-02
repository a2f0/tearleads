#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Binary Protobuf dispatch tests verifying Gate 3 transparency enforcement
//! inside `WasmSyncRuntime`: `SyncInit` manifest validation, outbound
//! `X-Tearleads-Known-Checkpoints` attachment, fail-closed refusal before any
//! SQLite trust write, rollback security incident recording, and resumable
//! `ConcurrentPinAdvance` `/proofs/consistency` follow-ups.

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_core::transparency::test_log::TestLog;
use tearleads_core::transparency::{
    LogProofBundle, RootIdentityPopLeaf, TransparencyDeploymentTier, TransparencyLeaf,
    TransparencyProofEnvelope, TransparencyTrustManifest, TransparencyVerificationPolicy,
    UnsignedRootIdentityPop, encode_transparency_proof_envelope_json, parse_known_checkpoints_json,
    serialize_transparency_trust_manifest, sign_root_identity_pop,
};
use tearleads_engine::transparency::{
    KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER, TransparencyEnforcementContext,
    capture_all_manifest_transparency_pins, enforce_transparency_proof_and_commit,
};
use tearleads_proto::engine::v1::{
    IdentityPinProvenance, RemoteOrgWorkflowOperation, RemoteOrgWorkflowRequest,
    RemoteOrgWorkflowResponse, RemoteWorkflowResult, SyncDeliverHttpResponseRequest,
    SyncDeliverHttpResponseResponse, SyncHttpHeader, SyncInitRequest, SyncInitResponse,
    SyncSetSessionRequest, SyncSetSessionResponse, sync_workflow_result,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::TestRes;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::test_host::{NativeCallbackHost, find_send_http_effect};
use crate::tests_proto_dispatch::ProtoHarness;

pub(crate) const LOG_ID: &str = "transparency.tearleads.com/v1/staging";
pub(crate) const API_ORIGIN: &str = "https://api.example";

/// The deployment-wide log of a staging deployment, with one witness.
pub(crate) fn staging_log(key_seed: u8, witness_seed: u8) -> TestLog {
    TestLog::new(LOG_ID, key_seed, &[("wit-proto-1", witness_seed)])
}

/// A manifest that trusts only `log`.
pub(crate) fn trusting(log: &TestLog) -> TransparencyTrustManifest {
    log.manifest(TransparencyDeploymentTier::Staging, &[])
}

/// The `transparencyProof` with one bundle.
pub(crate) fn bundle_envelope_json(bundle: &LogProofBundle) -> Value {
    let envelope = TransparencyProofEnvelope {
        logs: vec![bundle.clone()],
    };
    serde_json::from_str(&encode_transparency_proof_envelope_json(&envelope).unwrap()).unwrap()
}

/// Proves that the leaf `index` is one of the first `size`, to a client that knows `known`.
pub(crate) fn leaf_proof(
    log: &TestLog,
    (size, known, index): (usize, usize, usize),
    issued_at: &str,
    witnessed_at: u64,
) -> Value {
    let log = log.at(issued_at);
    bundle_envelope_json(&log.bundle((size, size), (known, known), witnessed_at, &[index]))
}

pub(crate) fn build_verified_user_identity(
    user_id: &str,
    seed: u8,
    now_iso: &str,
) -> (Value, TransparencyLeaf, String) {
    let (signing_pub, signing_sec) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let (encap_pub, _encap_sec) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
    let sign_fp = encode_lower_hex(&sha256_bytes(&signing_pub));
    let enc_fp = encode_lower_hex(&sha256_bytes(&encap_pub));
    let bundle_fp = tearleads_core::identity::user_identity_bundle_fingerprint(
        API_ORIGIN,
        user_id,
        &signing_pub,
        &encap_pub,
    );
    let unsigned = UnsignedRootIdentityPop {
        user_id: user_id.to_owned(),
        identity_trust_domain: API_ORIGIN.to_owned(),
        root_signing_key_fingerprint: sign_fp.clone(),
        root_recovery_key_fingerprint: enc_fp.clone(),
        identity_bundle_fingerprint: bundle_fp.clone(),
        signed_at: now_iso.to_owned(),
    };
    let stmt_hash = encode_lower_hex(&unsigned.statement_hash().unwrap());
    let signed = sign_root_identity_pop(unsigned, &signing_sec, &[], true).unwrap();
    let pop_val: Value = serde_json::from_str(&signed.to_canonical_json().unwrap()).unwrap();
    let leaf = TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: sign_fp.clone(),
        root_recovery_key_fingerprint: enc_fp.clone(),
        identity_bundle_fingerprint: bundle_fp,
        statement_hash: stmt_hash,
    });
    let body = json!({
        "userId": user_id,
        "formatVersion": 1,
        "signingSuite": "ML-DSA-87",
        "signingPublicKey": encode_canonical_base64(&signing_pub),
        "signingKeyFingerprint": sign_fp,
        "encapsulationSuite": "ML-KEM-1024",
        "encapsulationPublicKey": encode_canonical_base64(&encap_pub),
        "encapsulationKeyFingerprint": enc_fp,
        "rootIdentityPop": pop_val,
    });
    (body, leaf, sign_fp)
}

/// Starts a workflow of an organization, and returns the ID and the headers of
/// the request it sends.
fn start_org_workflow(
    h: &mut ProtoHarness,
    req: &RemoteOrgWorkflowRequest,
) -> TestRes<(u64, Vec<(String, String)>)> {
    let resp: RemoteOrgWorkflowResponse = h.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        req,
    )?;
    let status = resp.status.ok_or("missing status")?;
    let send = find_send_http_effect(&status).ok_or("expected SendHttp effect")?;
    let headers = send
        .headers
        .iter()
        .map(|hd| (hd.name.clone(), hd.value.clone()))
        .collect();
    Ok((send.request_id, headers))
}

pub(super) fn start_import_user(
    h: &mut ProtoHarness,
    user_id: &str,
    sign_fp: &str,
) -> TestRes<(u64, Vec<(String, String)>)> {
    let mut req = RemoteOrgWorkflowRequest::default();
    req.operation = RemoteOrgWorkflowOperation::ImportVerifiedUser.into();
    req.user_id = Some(user_id.to_owned());
    req.provenance = IdentityPinProvenance::Link.into();
    req.expected_signing_key_fingerprint = Some(sign_fp.to_owned());
    start_org_workflow(h, &req)
}

pub(crate) fn deliver_json(
    h: &mut ProtoHarness,
    request_id: u64,
    body: &Value,
) -> TestRes<SyncDeliverHttpResponseResponse> {
    deliver_json_with_status(h, request_id, 200, body)
}

fn deliver_json_with_status(
    h: &mut ProtoHarness,
    request_id: u64,
    status: u32,
    body: &Value,
) -> TestRes<SyncDeliverHttpResponseResponse> {
    h.call(
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &SyncDeliverHttpResponseRequest {
            request_id,
            status,
            headers: vec![SyncHttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: serde_json::to_vec(body).unwrap(),
        },
    )
}

/// The tree size that a request says the client has seen of its only log.
fn known_tree_size(headers: &[(String, String)]) -> TestRes<u64> {
    let (_, known) = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER))
        .ok_or("missing outbound known checkpoints header")?;
    let known = parse_known_checkpoints_json(known).unwrap();
    assert_eq!(known.len(), 1);
    Ok(known[0].seen_tree_size)
}

/// The tree size that the client has stored as the latest it has seen.
pub(super) fn pinned_tree_size(host: &NativeCallbackHost) -> u64 {
    get_transparency_log_pin(&mut HostStoragePort::new(host), LOG_ID)
        .unwrap()
        .unwrap()
        .latest_seen_checkpoint
        .unsigned
        .tree_size
}

/// Advances the stored pin with a proof of one leaf, as another request would.
pub(super) fn advance_pin(
    host: &NativeCallbackHost,
    fx: &TestLog,
    proof: LogProofBundle,
    leaf: &TransparencyLeaf,
    (now_unix_seconds, now_iso): (u64, &str),
) {
    let manifest = trusting(fx);
    let mut storage = HostStoragePort::new(host);
    let captured = capture_all_manifest_transparency_pins(&mut storage, &manifest).unwrap();
    let ctx = TransparencyEnforcementContext {
        manifest: &manifest,
        captured: &captured,
        envelope: &TransparencyProofEnvelope { logs: vec![proof] },
        required_leaves: std::slice::from_ref(leaf),
        required_log_ids: &[],
        policy: TransparencyVerificationPolicy::default(),
        trust_domain: Some(API_ORIGIN),
        operation: "test.advance_pin",
        organization_id: None,
        now_unix_seconds,
        now_iso,
    };
    let _ = enforce_transparency_proof_and_commit(&mut storage, &ctx).unwrap();
}

fn sync_init_manifest_req(manifest: String) -> SyncInitRequest {
    SyncInitRequest {
        api_origin: API_ORIGIN.to_owned(),
        app_kind: Some("documents".to_owned()),
        user_id: "alice".to_owned(),
        device_id: "dev-1".to_owned(),
        transparency_trust_manifest_json: Some(manifest),
        loro_lifetime: None,
    }
}

#[test]
fn sync_init_rejects_invalid_transparency_manifest_json() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    h.expect_err(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &sync_init_manifest_req("{\"version\":999}".to_owned()),
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}

fn init_proto_harness_with_log(
    log_seed: u8,
    witness_seed: u8,
) -> TestRes<(ProtoHarness, TestLog, u64, u64, String)> {
    let mut h = ProtoHarness::open_migrated()?;
    let now_ms = h.host.now_ms();
    let now_unix = now_ms / 1_000;
    let now_iso = format_epoch_ms_iso(now_ms);
    let fx = staging_log(log_seed, witness_seed);
    let manifest_json = serialize_transparency_trust_manifest(&trusting(&fx)).unwrap();
    let _: SyncInitResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &sync_init_manifest_req(manifest_json),
    )?;
    let _: SyncSetSessionResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &SyncSetSessionRequest {
            user_id: "alice".to_owned(),
            token: "tok-1".to_owned(),
            issued_at_ms: now_ms,
            login_ws_ticket: None,
        },
    )?;
    Ok((h, fx, now_ms, now_unix, now_iso))
}

fn remote_workflow_result(
    resp: &SyncDeliverHttpResponseResponse,
) -> TestRes<&RemoteWorkflowResult> {
    match resp
        .status
        .as_ref()
        .and_then(|s| s.last_workflow_result.as_ref())
        .and_then(|w| w.result.as_ref())
    {
        Some(sync_workflow_result::Result::RemoteWorkflow(r)) => Ok(r),
        other => Err(format!("expected remote workflow result, got {other:?}").into()),
    }
}

/// The workflow that the response was for failed with `code`.
#[track_caller]
fn assert_refused(resp: &SyncDeliverHttpResponseResponse, code: &str) {
    let workflow = remote_workflow_result(resp).unwrap();
    assert!(!workflow.ok);
    assert_eq!(workflow.error_code.as_deref(), Some(code));
}

#[test]
fn proto_import_verified_user_blocks_missing_proof_and_commits_honest_proof() -> TestRes<()> {
    let (mut h, mut fx, _now_ms, now_unix, now_iso) = init_proto_harness_with_log(0x11, 0x22)?;

    // 1. Missing transparencyProof fails closed BEFORE any SQLite identity pin write.
    let (bob_raw, bob_leaf, bob_fp) = build_verified_user_identity("bob", 0x31, &now_iso);
    let idx_bob = fx.append(&bob_leaf);
    let (req1, headers1) = start_import_user(&mut h, "bob", &bob_fp)?;
    assert_eq!(known_tree_size(&headers1)?, 0);

    assert_refused(
        &deliver_json(&mut h, req1, &bob_raw)?,
        "transparency_proof_refused",
    );
    {
        let mut storage = HostStoragePort::new(&h.host);
        assert!(get_trusted_user_identity_pin(&mut storage, API_ORIGIN, "bob")?.is_none());
    }

    // 2. Honest witnessed transparencyProof advances pin to treeSize=1 & stores identity pin.
    let mut bob_ok = bob_raw;
    bob_ok["transparencyProof"] = leaf_proof(&fx, (1, 0, idx_bob), &now_iso, now_unix - 10);
    let (req2, _) = start_import_user(&mut h, "bob", &bob_fp)?;
    let ok_resp = deliver_json(&mut h, req2, &bob_ok)?;
    let wf2 = remote_workflow_result(&ok_resp)?;
    assert!(wf2.ok, "unexpected error: {:?}", wf2.error);
    {
        let mut storage = HostStoragePort::new(&h.host);
        assert!(get_trusted_user_identity_pin(&mut storage, API_ORIGIN, "bob")?.is_some());
    }
    assert_eq!(pinned_tree_size(&h.host), 1);
    Ok(())
}

#[test]
fn proto_import_verified_user_blocks_rollback_and_records_incident() -> TestRes<()> {
    let (mut h, mut fx, _now_ms, now_unix, now_iso) = init_proto_harness_with_log(0x15, 0x25)?;

    let (mut bob_ok, bob_leaf, bob_fp) = build_verified_user_identity("bob", 0x35, &now_iso);
    let idx_bob = fx.append(&bob_leaf);
    bob_ok["transparencyProof"] = leaf_proof(&fx, (1, 0, idx_bob), &now_iso, now_unix - 10);
    let (req1, _) = start_import_user(&mut h, "bob", &bob_fp)?;
    assert!(remote_workflow_result(&deliver_json(&mut h, req1, &bob_ok)?)?.ok);

    // Advance to treeSize=2 via carol and verify outbound known checkpoint header advances to 1.
    let (mut carol_ok, carol_leaf, carol_fp) =
        build_verified_user_identity("carol", 0x41, &now_iso);
    let idx_carol = fx.append(&carol_leaf);
    carol_ok["transparencyProof"] = leaf_proof(&fx, (2, 1, idx_carol), &now_iso, now_unix - 5);
    let (req2, headers2) = start_import_user(&mut h, "carol", &carol_fp)?;
    assert_eq!(known_tree_size(&headers2)?, 1);
    assert!(remote_workflow_result(&deliver_json(&mut h, req2, &carol_ok)?)?.ok);

    // Deliver rolled-back treeSize=1 on a fresh request for dave -> fails closed + incident.
    let (mut dave_rb, _dave_leaf, dave_fp) = build_verified_user_identity("dave", 0x51, &now_iso);
    dave_rb["transparencyProof"] = leaf_proof(&fx, (1, 0, idx_bob), &now_iso, now_unix - 5);
    let (req3, _) = start_import_user(&mut h, "dave", &dave_fp)?;
    assert_refused(
        &deliver_json(&mut h, req3, &dave_rb)?,
        "transparency_security_violation",
    );
    {
        let mut storage = HostStoragePort::new(&h.host);
        assert!(get_trusted_user_identity_pin(&mut storage, API_ORIGIN, "dave")?.is_none());
        let incidents = list_security_incidents(&mut storage, 50)?;
        assert!(incidents.iter().any(|i| i.code == "rollback"));
    }
    Ok(())
}

fn start_load_policy_history(
    h: &mut ProtoHarness,
    org_id: &str,
    pinned_state_hash: &str,
) -> TestRes<(u64, Vec<(String, String)>)> {
    let mut req = RemoteOrgWorkflowRequest::default();
    req.operation = RemoteOrgWorkflowOperation::LoadPolicyHistoryPage.into();
    req.organization_id = Some(org_id.to_owned());
    req.principal_type = Some("organization".to_owned());
    req.principal_id = Some(org_id.to_owned());
    req.pinned_state_hash = Some(pinned_state_hash.to_owned());
    start_org_workflow(h, &req)
}

#[test]
fn proto_concurrent_pin_advance_triggers_consistency_followup_and_commits() -> TestRes<()> {
    use tearleads_core::keying::enums::ManagedPrincipalKind;
    use tearleads_core::transparency::PrincipalPolicyHeadLeaf;

    let (mut h, mut fx, _now_ms, now_unix, now_iso) = init_proto_harness_with_log(0x61, 0x62)?;

    let (mut u1_body, l1, fp1) = build_verified_user_identity("u1", 0x71, &now_iso);
    let (_, l2, _) = build_verified_user_identity("u2", 0x72, &now_iso);
    let pol_state_hash = "a".repeat(64);
    let pol_key_fp = "b".repeat(64);
    let l_pol = TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: "org-1".to_owned(),
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: "org-1".to_owned(),
        policy_version: 1,
        prev_hash: None,
        state_hash: pol_state_hash.clone(),
        key_epoch: 1,
        key_fingerprint: pol_key_fp.clone(),
    });
    let idx0 = fx.append(&l1);
    let idx1 = fx.append(&l2);
    let idx2 = fx.append(&l_pol);

    // Advance pin honestly to treeSize=1 via u1.
    u1_body["transparencyProof"] = leaf_proof(&fx, (1, 0, idx0), &now_iso, now_unix - 20);
    let (req1, _) = start_import_user(&mut h, "u1", &fp1)?;
    let _ = deliver_json(&mut h, req1, &u1_body)?;

    // Start LoadPolicyHistoryPage (captures pin=1 at the HTTP boundary),
    // then concurrently advance durable pin 1 -> 2.
    let (req3, _) = start_load_policy_history(&mut h, "org-1", &pol_state_hash)?;
    advance_pin(
        &h.host,
        &fx,
        fx.at(&now_iso)
            .bundle((2, 2), (1, 1), now_unix - 10, &[idx1]),
        &l2,
        (now_unix, &now_iso),
    );

    // Deliver policy history response built against treeSize=1 -> treeSize=3 and drive bridge follow-up.
    let pol_body = json!({
        "currentState": {
            "principalType": "organization",
            "principalId": "org-1",
            "version": 1,
            "prevStateHash": Value::Null,
            "stateHash": pol_state_hash,
            "keyEpoch": 1,
            "keyFingerprint": pol_key_fp,
        },
        "previousStates": [],
        "transparencyProof": leaf_proof(&fx, (3, 1, idx2), &now_iso, now_unix - 5),
    });
    let mut step_resp = deliver_json(&mut h, req3, &pol_body)?;
    let bridge_body = json!({ "nodeHashes": fx.consistency(2, 3) });
    let mut followup_count = 0_usize;
    loop {
        let status = step_resp.status.as_ref().ok_or("missing status")?;
        let Some(send) = find_send_http_effect(status) else {
            break;
        };
        assert!(
            send.url.contains("/proofs/consistency?first=2&second=3"),
            "unexpected followup url: {}",
            send.url
        );
        followup_count += 1;
        step_resp = deliver_json(&mut h, send.request_id, &bridge_body)?;
    }
    assert!(followup_count >= 1);
    assert_eq!(pinned_tree_size(&h.host), 3);
    Ok(())
}

#[test]
fn proto_empty_2xx_response_on_wired_route_fails_closed() -> TestRes<()> {
    let (mut h, _fx, _now_ms, _now_unix, _now_iso) = init_proto_harness_with_log(0x81, 0x82)?;
    let (req1, _) = start_load_policy_history(&mut h, "org-1", &"c".repeat(64))?;
    let resp: SyncDeliverHttpResponseResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &SyncDeliverHttpResponseRequest {
            request_id: req1,
            status: 200,
            headers: Vec::new(),
            body: Vec::new(),
        },
    )?;
    assert_refused(&resp, "transparency_proof_refused");
    Ok(())
}

#[test]
fn proto_202_preparation_pending_retries_and_unexpected_202_fails_closed() -> TestRes<()> {
    let (mut h, _fx, _now_ms, _now_unix, _now_iso) = init_proto_harness_with_log(0x91, 0x92)?;

    // 1. 202 principal_history_preparation_pending is delivered unverified so the runtime retries.
    let (req1, _) = start_load_policy_history(&mut h, "org-1", &"d".repeat(64))?;
    let pending_resp = deliver_json_with_status(
        &mut h,
        req1,
        202,
        &json!({
            "code": "principal_history_preparation_pending",
            "committed": false,
        }),
    )?;
    let pending_status = pending_resp.status.as_ref().ok_or("missing status")?;
    assert!(pending_status.last_workflow_result.is_none());
    let retry_req_id = find_send_http_effect(pending_status)
        .ok_or("expected retry SendHttp effect after 202 preparation pending")?
        .request_id;

    // 2. Non-pending 202 without transparencyProof fails closed.
    let bad_202 =
        deliver_json_with_status(&mut h, retry_req_id, 202, &json!({ "status": "accepted" }))?;
    assert_refused(&bad_202, "transparency_proof_refused");
    Ok(())
}

#[test]
fn doc_lane_404_on_transparency_followup_is_not_classified_as_access_loss() {
    use super::tests_transparency_tape_and_followup::ctr_manifest_leaf;
    use crate::documents::tests_child_projection_fixtures::build_container_fixture_impl;
    use crate::host_bridge::{EngineHostCallbacks as _, HostRng, format_epoch_ms_iso};
    use crate::remote::tests_mutations::ROOT_ID;
    use crate::sync::tests_live_sync::{ORG_ID, setup_authed_engine};
    use crate::sync::tests_live_sync_fixtures::{
        deliver_http_json, expect_post, find_http_effect, sync_step_json,
    };

    let (host, mut state, actor) = setup_authed_engine(true);
    let (now_unix, now_iso) = (host.now_ms() / 1_000, format_epoch_ms_iso(host.now_ms()));
    let mut fx = staging_log(0x83, 0x84);
    state
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(trusting(&fx)));
    let l0 = ctr_manifest_leaf("seed-0", &"1".repeat(64));
    let l1 = ctr_manifest_leaf("seed-1", &"2".repeat(64));
    let root_ctr = build_container_fixture_impl(
        &mut HostRng::new(&host),
        ORG_ID,
        ROOT_ID,
        None,
        None,
        &actor,
        None,
    );
    let l_root = ctr_manifest_leaf(ROOT_ID, &root_ctr.manifest_hash);
    let (i0, i1, i_root) = (fx.append(&l0), fx.append(&l1), fx.append(&l_root));
    let pin = |fx: &TestLog, size: usize, idx: usize, leaf: &TransparencyLeaf| {
        let proof =
            fx.at(&now_iso)
                .bundle((size, size), (size - 1, size - 1), now_unix - 10, &[idx]);
        advance_pin(&host, fx, proof, leaf, (now_unix, &now_iso));
    };
    pin(&fx, 1, i0, &l0);

    crate::test_host::queue_doc_sync_proto(&host, &mut state, "local-404", "doc-404");
    let step = sync_step_json(&host, &mut state);
    let proj_req_id = expect_post(&step, "/documents/writer-projections/query");
    pin(&fx, 2, i1, &l1);

    let mut proj_resp = json!({
        "bundles": { root_ctr.manifest_hash.clone(): root_ctr.bundle },
        "omittedBundles": [], "policyEvidenceByOrganization": {},
        "results": [{
            "documentId": "doc-404",
            "failure": { "status": 404, "code": "document_not_found", "error": "not found" }
        }],
    });
    proj_resp["transparencyProof"] = leaf_proof(&fx, (3, 1, i_root), &now_iso, now_unix - 5);
    let pending = deliver_http_json(&host, &mut state, proj_req_id, 200, &proj_resp);
    let (followup_id, method, f_url, _) =
        find_http_effect(&pending).expect("expected /proofs/consistency follow-up");
    assert_eq!(method, "GET");
    assert!(
        f_url.contains("/proofs/consistency?first=2&second=3"),
        "{f_url}"
    );

    let after_404 = deliver_http_json(
        &host,
        &mut state,
        followup_id,
        404,
        &json!({ "error": "tree size exceeds signed frontier" }),
    );
    assert!(
        after_404["primaryAttention"].is_null(),
        "404 on transparency follow-up must not classify lane as access-loss: {after_404}"
    );
    assert!(
        after_404["lastLaneErrors"]["doc:doc-404"].is_string(),
        "{after_404}"
    );
}
