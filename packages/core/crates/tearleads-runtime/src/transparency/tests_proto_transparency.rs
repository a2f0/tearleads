#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Binary Protobuf dispatch tests verifying Gate 3 transparency enforcement
//! inside `WasmSyncRuntime`: `SyncInit` manifest validation, outbound
//! `X-Tearleads-Known-Checkpoints` attachment, fail-closed refusal before any
//! SQLite trust write, rollback security incident recording, and resumable
//! `ConcurrentPinAdvance` `/proofs/consistency` follow-ups.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_core::transparency::{
    Digest, GenesisSnapshotAnchor, LogProofBundle, PinnedWitnessKey, RootIdentityPopLeaf,
    SignedTransparencyCheckpoint, TRANSPARENCY_TRUST_MANIFEST_VERSION, TransparencyDeploymentTier,
    TransparencyInclusionProofEntry, TransparencyLeaf, TransparencyProofEnvelope,
    TransparencyTrustManifest, TransparencyVerificationPolicy, TrustedTransparencyLog,
    UnsignedRootIdentityPop, UnsignedTransparencyCheckpoint, WitnessCosignatureAlgorithm,
    ed25519_public_key_from_seed, parse_known_checkpoints_json, rfc6962_create_consistency_proof,
    rfc6962_create_inclusion_proof, rfc6962_leaf_hash, rfc6962_merkle_root,
    serialize_transparency_trust_manifest, sign_root_identity_pop, sign_transparency_checkpoint,
    sign_witness_cosignature_ed25519,
};
use tearleads_engine::transparency::{
    KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER, TransparencyEnforcementContext,
    capture_all_manifest_transparency_pins, enforce_transparency_proof_and_commit,
};
use tearleads_proto::engine::v1::{
    IdentityPinProvenance, RemoteOrgWorkflowOperation, RemoteOrgWorkflowRequest,
    RemoteOrgWorkflowResponse, RemoteWorkflowResult, SyncDeliverHttpResponseRequest,
    SyncDeliverHttpResponseResponse, SyncHttpHeader, SyncInitRequest, SyncInitResponse,
    SyncSetSessionRequest, SyncSetSessionResponse, host_effect, sync_workflow_result,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::TestRes;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::tests_proto_dispatch::ProtoHarness;

pub(super) const LOG_ID: &str = "transparency.tearleads.com/v1/staging";
const API_ORIGIN: &str = "https://api.example";

pub(super) struct ProtoLogFixture {
    log: TrustedTransparencyLog,
    sk: Vec<u8>,
    witness_seed: [u8; 32],
    leaf_hashes: Vec<Digest>,
}

impl ProtoLogFixture {
    pub(super) fn new(key_seed: [u8; 32], witness_seed: [u8; 32]) -> Self {
        let (pk, sk) = ml_dsa87_keygen(&key_seed).unwrap();
        let witness = PinnedWitnessKey {
            witness_id: "wit-proto-1".to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: ed25519_public_key_from_seed(&witness_seed).to_vec(),
        };
        Self {
            log: TrustedTransparencyLog {
                log_id: LOG_ID.to_owned(),
                log_ml_dsa87_public_key: pk,
                c2sp_ed25519_public_key: None,
                genesis_anchor: GenesisSnapshotAnchor::greenfield(),
                witnesses: vec![witness],
                required_witnesses: 1,
                max_colluding_faults: 0,
            },
            sk,
            witness_seed,
            leaf_hashes: Vec::new(),
        }
    }

    pub(super) fn manifest(&self) -> TransparencyTrustManifest {
        TransparencyTrustManifest {
            version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
            tier: TransparencyDeploymentTier::Staging,
            global_log: self.log.clone(),
            org_shards: BTreeMap::new(),
        }
    }

    pub(super) fn append(&mut self, leaf: &TransparencyLeaf) -> usize {
        let frame = leaf.canonical_frame_bytes().unwrap();
        self.leaf_hashes.push(rfc6962_leaf_hash(&frame));
        self.leaf_hashes.len() - 1
    }

    fn checkpoint(
        &self,
        size: usize,
        now_iso: &str,
        wit_ts: Option<u64>,
    ) -> SignedTransparencyCheckpoint {
        let root = rfc6962_merkle_root(&self.leaf_hashes[..size]);
        let unsigned = UnsignedTransparencyCheckpoint {
            log_id: LOG_ID.to_owned(),
            tree_size: u64::try_from(size).unwrap(),
            log_root: encode_lower_hex(&root),
            map_root: None,
            issued_at: now_iso.to_owned(),
            log_key_fingerprint: self.log.log_key_fingerprint(),
        };
        let body = unsigned.to_c2sp_note_body().unwrap();
        let mut signed = sign_transparency_checkpoint(unsigned, &self.sk, &[], true, None).unwrap();
        if let Some(ts) = wit_ts {
            signed.witness_cosignatures.push(
                sign_witness_cosignature_ed25519("wit-proto-1", &self.witness_seed, &body, ts)
                    .unwrap(),
            );
        }
        signed
    }

    pub(super) fn bundle(
        &self,
        size: usize,
        prev: usize,
        now_iso: &str,
        wit_ts: u64,
        idx: usize,
    ) -> LogProofBundle {
        self.bundle_indices(size, prev, now_iso, wit_ts, &[idx])
    }

    pub(super) fn bundle_indices(
        &self,
        size: usize,
        prev: usize,
        now_iso: &str,
        wit_ts: u64,
        idxs: &[usize],
    ) -> LogProofBundle {
        let consistency = |a: usize, b: usize| -> Vec<String> {
            if a == 0 || a == b {
                return Vec::new();
            }
            rfc6962_create_consistency_proof(&self.leaf_hashes[..b], u64::try_from(a).unwrap())
                .unwrap()
                .iter()
                .map(|d| encode_lower_hex(d))
                .collect()
        };
        let inclusions = idxs
            .iter()
            .map(|&idx| {
                let path = rfc6962_create_inclusion_proof(
                    &self.leaf_hashes[..size],
                    u64::try_from(idx).unwrap(),
                )
                .unwrap();
                TransparencyInclusionProofEntry {
                    leaf_hash: encode_lower_hex(&self.leaf_hashes[idx]),
                    leaf_index: u64::try_from(idx).unwrap(),
                    audit_path: path.iter().map(|d| encode_lower_hex(d)).collect(),
                    canonical_leaf_json: None,
                }
            })
            .collect();
        LogProofBundle {
            log_id: LOG_ID.to_owned(),
            current_checkpoint: self.checkpoint(size, now_iso, None),
            witnessed_checkpoint: self.checkpoint(size, now_iso, Some(wit_ts)),
            witness_consistency_proof: Vec::new(),
            client_consistency_proof: consistency(prev, size),
            client_witness_consistency_proof: consistency(prev, size),
            inclusions,
        }
    }

    fn consistency_hex(&self, first: usize, second: usize) -> Vec<String> {
        rfc6962_create_consistency_proof(&self.leaf_hashes[..second], u64::try_from(first).unwrap())
            .unwrap()
            .iter()
            .map(|d| encode_lower_hex(d))
            .collect()
    }
}

pub(super) fn bundle_envelope_json(bundle: &LogProofBundle) -> Value {
    let cur: Value =
        serde_json::from_str(&bundle.current_checkpoint.to_canonical_json().unwrap()).unwrap();
    let wit: Value =
        serde_json::from_str(&bundle.witnessed_checkpoint.to_canonical_json().unwrap()).unwrap();
    let incs: Vec<Value> = bundle
        .inclusions
        .iter()
        .map(|inc| {
            let mut obj = json!({
                "leafHash": inc.leaf_hash,
                "leafIndex": inc.leaf_index,
                "auditPath": inc.audit_path,
            });
            if let Some(canon) = &inc.canonical_leaf_json {
                obj["canonicalLeafJson"] = json!(canon);
            }
            obj
        })
        .collect();
    json!({
        "logs": [{
            "logId": bundle.log_id,
            "currentCheckpoint": cur,
            "witnessedCheckpoint": wit,
            "witnessConsistencyProof": bundle.witness_consistency_proof,
            "clientConsistencyProof": bundle.client_consistency_proof,
            "clientWitnessConsistencyProof": bundle.client_witness_consistency_proof,
            "inclusions": incs,
        }]
    })
}

fn build_verified_user_identity(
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

fn start_import_user(
    h: &mut ProtoHarness,
    user_id: &str,
    sign_fp: &str,
) -> TestRes<(u64, Vec<(String, String)>)> {
    let mut req = RemoteOrgWorkflowRequest::default();
    req.operation = RemoteOrgWorkflowOperation::ImportVerifiedUser.into();
    req.user_id = Some(user_id.to_owned());
    req.provenance = IdentityPinProvenance::Link.into();
    req.expected_signing_key_fingerprint = Some(sign_fp.to_owned());
    let resp: RemoteOrgWorkflowResponse = h.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        &req,
    )?;
    let status = resp.status.ok_or("missing status")?;
    let send = status
        .effects
        .iter()
        .find_map(|e| match &e.effect {
            Some(host_effect::Effect::SendHttp(s)) => Some(s),
            _ => None,
        })
        .ok_or("expected SendHttp effect")?;
    let headers = send
        .headers
        .iter()
        .map(|hd| (hd.name.clone(), hd.value.clone()))
        .collect();
    Ok((send.request_id, headers))
}

fn deliver_json(
    h: &mut ProtoHarness,
    request_id: u64,
    body: &Value,
) -> TestRes<SyncDeliverHttpResponseResponse> {
    h.call(
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &SyncDeliverHttpResponseRequest {
            request_id,
            status: 200,
            headers: vec![SyncHttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: serde_json::to_vec(body).unwrap(),
        },
    )
}

#[test]
fn sync_init_rejects_invalid_transparency_manifest_json() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    h.expect_err(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &SyncInitRequest {
            api_origin: API_ORIGIN.to_owned(),
            app_kind: Some("documents".to_owned()),
            user_id: "alice".to_owned(),
            device_id: "dev-1".to_owned(),
            transparency_trust_manifest_json: Some("{\"version\":999}".to_owned()),
        },
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}

fn init_proto_harness_with_log(
    log_seed: [u8; 32],
    witness_seed: [u8; 32],
) -> TestRes<(ProtoHarness, ProtoLogFixture, u64, u64, String)> {
    let mut h = ProtoHarness::open_migrated()?;
    let now_ms = h.host.now_ms();
    let now_unix = now_ms / 1_000;
    let now_iso = format_epoch_ms_iso(now_ms);
    let fx = ProtoLogFixture::new(log_seed, witness_seed);
    let manifest_json = serialize_transparency_trust_manifest(&fx.manifest()).unwrap();
    let _: SyncInitResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &SyncInitRequest {
            api_origin: API_ORIGIN.to_owned(),
            app_kind: Some("documents".to_owned()),
            user_id: "alice".to_owned(),
            device_id: "dev-1".to_owned(),
            transparency_trust_manifest_json: Some(manifest_json),
        },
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

#[test]
fn proto_import_verified_user_blocks_missing_proof_and_commits_honest_proof() -> TestRes<()> {
    let (mut h, mut fx, _now_ms, now_unix, now_iso) =
        init_proto_harness_with_log([0x11; 32], [0x22; 32])?;

    // 1. Missing transparencyProof fails closed BEFORE any SQLite identity pin write.
    let (bob_raw, bob_leaf, bob_fp) = build_verified_user_identity("bob", 0x31, &now_iso);
    let idx_bob = fx.append(&bob_leaf);
    let (req1, headers1) = start_import_user(&mut h, "bob", &bob_fp)?;
    let known_raw = headers1
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case(KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER))
        .map(|(_, v)| v.as_str())
        .ok_or("missing outbound known checkpoints header")?;
    let known1 = parse_known_checkpoints_json(known_raw).unwrap();
    assert_eq!(known1.len(), 1);
    assert_eq!(known1[0].seen_tree_size, 0);

    let bad_resp = deliver_json(&mut h, req1, &bob_raw)?;
    let wf1 = remote_workflow_result(&bad_resp)?;
    assert!(!wf1.ok);
    assert_eq!(
        wf1.error_code.as_deref(),
        Some("transparency_proof_refused")
    );
    {
        let mut storage = HostStoragePort::new(&h.host);
        assert!(get_trusted_user_identity_pin(&mut storage, API_ORIGIN, "bob")?.is_none());
    }

    // 2. Honest witnessed transparencyProof advances pin to treeSize=1 & stores identity pin.
    let mut bob_ok = bob_raw;
    bob_ok["transparencyProof"] =
        bundle_envelope_json(&fx.bundle(1, 0, &now_iso, now_unix - 10, idx_bob));
    let (req2, _) = start_import_user(&mut h, "bob", &bob_fp)?;
    let ok_resp = deliver_json(&mut h, req2, &bob_ok)?;
    let wf2 = remote_workflow_result(&ok_resp)?;
    assert!(wf2.ok, "unexpected error: {:?}", wf2.error);
    {
        let mut storage = HostStoragePort::new(&h.host);
        assert!(get_trusted_user_identity_pin(&mut storage, API_ORIGIN, "bob")?.is_some());
        let pin = get_transparency_log_pin(&mut storage, LOG_ID)?.unwrap();
        assert_eq!(pin.latest_seen_checkpoint.unsigned.tree_size, 1);
    }
    Ok(())
}

#[test]
fn proto_import_verified_user_blocks_rollback_and_records_incident() -> TestRes<()> {
    let (mut h, mut fx, _now_ms, now_unix, now_iso) =
        init_proto_harness_with_log([0x15; 32], [0x25; 32])?;

    let (mut bob_ok, bob_leaf, bob_fp) = build_verified_user_identity("bob", 0x35, &now_iso);
    let idx_bob = fx.append(&bob_leaf);
    bob_ok["transparencyProof"] =
        bundle_envelope_json(&fx.bundle(1, 0, &now_iso, now_unix - 10, idx_bob));
    let (req1, _) = start_import_user(&mut h, "bob", &bob_fp)?;
    assert!(remote_workflow_result(&deliver_json(&mut h, req1, &bob_ok)?)?.ok);

    // Advance to treeSize=2 via carol and verify outbound known checkpoint header advances to 1.
    let (mut carol_ok, carol_leaf, carol_fp) =
        build_verified_user_identity("carol", 0x41, &now_iso);
    let idx_carol = fx.append(&carol_leaf);
    carol_ok["transparencyProof"] =
        bundle_envelope_json(&fx.bundle(2, 1, &now_iso, now_unix - 5, idx_carol));
    let (req2, headers2) = start_import_user(&mut h, "carol", &carol_fp)?;
    let known2 = parse_known_checkpoints_json(
        headers2
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER))
            .unwrap()
            .1
            .as_str(),
    )
    .unwrap();
    assert_eq!(known2[0].seen_tree_size, 1);
    assert!(remote_workflow_result(&deliver_json(&mut h, req2, &carol_ok)?)?.ok);

    // Deliver rolled-back treeSize=1 on a fresh request for dave -> fails closed + incident.
    let (mut dave_rb, _dave_leaf, dave_fp) = build_verified_user_identity("dave", 0x51, &now_iso);
    dave_rb["transparencyProof"] =
        bundle_envelope_json(&fx.bundle(1, 0, &now_iso, now_unix - 5, idx_bob));
    let (req3, _) = start_import_user(&mut h, "dave", &dave_fp)?;
    let rb_resp = deliver_json(&mut h, req3, &dave_rb)?;
    let wf3 = remote_workflow_result(&rb_resp)?;
    assert!(!wf3.ok);
    assert_eq!(
        wf3.error_code.as_deref(),
        Some("transparency_security_violation")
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
    let resp: RemoteOrgWorkflowResponse = h.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        &req,
    )?;
    let status = resp.status.ok_or("missing status")?;
    let send = status
        .effects
        .iter()
        .find_map(|e| match &e.effect {
            Some(host_effect::Effect::SendHttp(s)) => Some(s),
            _ => None,
        })
        .ok_or("expected SendHttp effect")?;
    let headers = send
        .headers
        .iter()
        .map(|hd| (hd.name.clone(), hd.value.clone()))
        .collect();
    Ok((send.request_id, headers))
}

#[test]
fn proto_concurrent_pin_advance_triggers_consistency_followup_and_commits() -> TestRes<()> {
    use tearleads_core::keying::enums::ManagedPrincipalKind;
    use tearleads_core::transparency::PrincipalPolicyHeadLeaf;

    let (mut h, mut fx, _now_ms, now_unix, now_iso) =
        init_proto_harness_with_log([0x61; 32], [0x62; 32])?;
    let manifest = fx.manifest();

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
    u1_body["transparencyProof"] =
        bundle_envelope_json(&fx.bundle(1, 0, &now_iso, now_unix - 20, idx0));
    let (req1, _) = start_import_user(&mut h, "u1", &fp1)?;
    let _ = deliver_json(&mut h, req1, &u1_body)?;

    // Start LoadPolicyHistoryPage (captures pin=1 at the HTTP boundary),
    // then concurrently advance durable pin 1 -> 2.
    let (req3, _) = start_load_policy_history(&mut h, "org-1", &pol_state_hash)?;
    {
        let mut storage = HostStoragePort::new(&h.host);
        let cap = capture_all_manifest_transparency_pins(&mut storage, &manifest).unwrap();
        let env2 = TransparencyProofEnvelope {
            logs: vec![fx.bundle(2, 1, &now_iso, now_unix - 10, idx1)],
        };
        let ctx = TransparencyEnforcementContext {
            manifest: &manifest,
            captured: &cap,
            envelope: &env2,
            required_leaves: std::slice::from_ref(&l2),
            required_log_ids: &[],
            policy: TransparencyVerificationPolicy::default(),
            trust_domain: Some(API_ORIGIN),
            operation: "concurrent.test",
            organization_id: None,
            now_unix_seconds: now_unix,
            now_iso: &now_iso,
        };
        let _ = enforce_transparency_proof_and_commit(&mut storage, &ctx).unwrap();
    }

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
        "transparencyProof": bundle_envelope_json(&fx.bundle(3, 1, &now_iso, now_unix - 5, idx2)),
    });
    let mut step_resp = deliver_json(&mut h, req3, &pol_body)?;
    let bridge_body = json!({ "nodeHashes": fx.consistency_hex(2, 3) });
    let mut followup_count = 0_usize;
    loop {
        let status = step_resp.status.as_ref().ok_or("missing status")?;
        let Some(send) = status.effects.iter().find_map(|e| match &e.effect {
            Some(host_effect::Effect::SendHttp(s)) => Some(s),
            _ => None,
        }) else {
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
    let mut storage = HostStoragePort::new(&h.host);
    let pin = get_transparency_log_pin(&mut storage, LOG_ID)?.unwrap();
    assert_eq!(pin.latest_seen_checkpoint.unsigned.tree_size, 3);
    Ok(())
}

#[test]
fn proto_empty_2xx_response_on_wired_route_fails_closed() -> TestRes<()> {
    let (mut h, _fx, _now_ms, _now_unix, _now_iso) =
        init_proto_harness_with_log([0x81; 32], [0x82; 32])?;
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
    let wf = remote_workflow_result(&resp)?;
    assert!(!wf.ok);
    assert_eq!(wf.error_code.as_deref(), Some("transparency_proof_refused"));
    Ok(())
}

#[test]
fn proto_202_preparation_pending_retries_and_unexpected_202_fails_closed() -> TestRes<()> {
    let (mut h, _fx, _now_ms, _now_unix, _now_iso) =
        init_proto_harness_with_log([0x91; 32], [0x92; 32])?;

    // 1. 202 principal_history_preparation_pending is delivered unverified so the runtime retries.
    let (req1, _) = start_load_policy_history(&mut h, "org-1", &"d".repeat(64))?;
    let pending_resp: SyncDeliverHttpResponseResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &SyncDeliverHttpResponseRequest {
            request_id: req1,
            status: 202,
            headers: vec![SyncHttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: serde_json::to_vec(&json!({
                "code": "principal_history_preparation_pending",
                "committed": false,
            }))
            .unwrap(),
        },
    )?;
    let pending_status = pending_resp.status.as_ref().ok_or("missing status")?;
    assert!(pending_status.last_workflow_result.is_none());
    let retry_req_id = pending_status
        .effects
        .iter()
        .find_map(|e| match &e.effect {
            Some(host_effect::Effect::SendHttp(s)) => Some(s.request_id),
            _ => None,
        })
        .ok_or("expected retry SendHttp effect after 202 preparation pending")?;

    // 2. Non-pending 202 without transparencyProof fails closed.
    let bad_202: SyncDeliverHttpResponseResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &SyncDeliverHttpResponseRequest {
            request_id: retry_req_id,
            status: 202,
            headers: vec![SyncHttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: serde_json::to_vec(&json!({ "status": "accepted" })).unwrap(),
        },
    )?;
    let bad_wf = remote_workflow_result(&bad_202)?;
    assert!(!bad_wf.ok);
    assert_eq!(
        bad_wf.error_code.as_deref(),
        Some("transparency_proof_refused")
    );
    Ok(())
}

fn commit_doc_lane_pin(
    host: &crate::test_host::NativeCallbackHost,
    fx: &ProtoLogFixture,
    manifest: &TransparencyTrustManifest,
    (size, prev, idx): (usize, usize, usize),
    leaf: &TransparencyLeaf,
    (now_unix, now_iso): (u64, &str),
) {
    let mut storage = HostStoragePort::new(host);
    let cap = capture_all_manifest_transparency_pins(&mut storage, manifest).unwrap();
    let env = TransparencyProofEnvelope {
        logs: vec![fx.bundle(size, prev, now_iso, now_unix - 10, idx)],
    };
    let ctx = TransparencyEnforcementContext {
        manifest,
        captured: &cap,
        envelope: &env,
        required_leaves: std::slice::from_ref(leaf),
        required_log_ids: &[],
        policy: TransparencyVerificationPolicy::default(),
        trust_domain: Some(API_ORIGIN),
        operation: "test.seed",
        organization_id: None,
        now_unix_seconds: now_unix,
        now_iso,
    };
    let _ = enforce_transparency_proof_and_commit(&mut storage, &ctx).unwrap();
}

#[test]
fn doc_lane_404_on_transparency_followup_is_not_classified_as_access_loss() {
    use crate::documents::tests_child_projection_fixtures::build_container_fixture_impl;
    use crate::host_bridge::{EngineHostCallbacks as _, HostRng, format_epoch_ms_iso};
    use crate::remote::tests_mutations::ROOT_ID;
    use crate::sync::tests_live_sync::{ORG_ID, setup_authed_engine};
    use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
    use tearleads_core::transparency::{AccessManifestHeadLeaf, TransparencyManifestObjectKind};

    let (host, mut state, actor) = setup_authed_engine(true);
    let (now_unix, now_iso) = (host.now_ms() / 1_000, format_epoch_ms_iso(host.now_ms()));
    let mut fx = ProtoLogFixture::new([0x83; 32], [0x84; 32]);
    let manifest = fx.manifest();
    state
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(manifest.clone()));
    let mk = |id: &str, mh: String| {
        TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
            object_kind: TransparencyManifestObjectKind::Container,
            object_id: id.to_owned(),
            organization_id: ORG_ID.to_owned(),
            epoch: 1,
            prev_hash: None,
            manifest_hash: mh,
        })
    };
    let (l0, l1) = (mk("seed-0", "1".repeat(64)), mk("seed-1", "2".repeat(64)));
    let root_ctr = build_container_fixture_impl(
        &mut HostRng::new(&host),
        ORG_ID,
        ROOT_ID,
        None,
        None,
        &actor,
        None,
    );
    let l_root = mk(ROOT_ID, root_ctr.manifest_hash.clone());
    let (i0, i1, i_root) = (fx.append(&l0), fx.append(&l1), fx.append(&l_root));
    commit_doc_lane_pin(&host, &fx, &manifest, (1, 0, i0), &l0, (now_unix, &now_iso));

    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "local-404", "documentId": "doc-404" }),
    );
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (proj_req_id, _, url, _) = find_http_effect(&step).expect("doc writer-projections query");
    assert!(url.contains("/documents/writer-projections/query"));
    commit_doc_lane_pin(&host, &fx, &manifest, (2, 1, i1), &l1, (now_unix, &now_iso));

    let mut proj_resp = json!({
        "bundles": { root_ctr.manifest_hash.clone(): root_ctr.bundle },
        "omittedBundles": [], "policyEvidenceByOrganization": {},
        "results": [{
            "documentId": "doc-404",
            "failure": { "status": 404, "code": "document_not_found", "error": "not found" }
        }],
    });
    proj_resp["transparencyProof"] =
        bundle_envelope_json(&fx.bundle(3, 1, &now_iso, now_unix - 5, i_root));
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
