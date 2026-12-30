//! Step-driven `WasmSyncRuntime` verified-read (`importVerifiedUser`) online
//! transparency enforcement tests: outbound `X-Tearleads-Known-Checkpoints`,
//! atomic dual-pin CAS, and `manages_own_savepoint()` durability for both
//! `security_incidents` on rollback and monotonic log pins on witness expiry.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::encode_lower_hex;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{
    Digest, GenesisSnapshotAnchor, PinnedWitnessKey, TRANSPARENCY_TRUST_MANIFEST_VERSION,
    TransparencyDeploymentTier, TransparencyTrustManifest, TrustedTransparencyLog,
    UnsignedTransparencyCheckpoint, WitnessCosignatureAlgorithm, ed25519_public_key_from_seed,
    parse_known_checkpoints_json, rfc6962_create_consistency_proof, rfc6962_create_inclusion_proof,
    rfc6962_leaf_hash, rfc6962_merkle_root, sign_transparency_checkpoint,
    sign_witness_cosignature_ed25519, verify_root_identity_pop,
};
use tearleads_engine::sync::artifact_from_json;
use tearleads_engine::sync::transparency_gate::KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::sync::tests_http_slot_races::{identity_answer, import_user};
use crate::sync::tests_http_slots::Sync;
use crate::sync::tests_live_sync::setup_authed_engine;

pub(crate) const RUNTIME_ORIGIN: &str = "https://api.example";
pub(crate) const LOG_ID: &str = "transparency.tearleads.com/v1/staging";
const WITNESS_ID: &str = "witness.runtime";
const WITNESS_SEED: [u8; 32] = [0x42; 32];

pub(crate) fn make_runtime_manifest(seed: u8) -> (TransparencyTrustManifest, String, Vec<u8>) {
    let (pk, sk) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let log = TrustedTransparencyLog {
        log_id: LOG_ID.to_owned(),
        log_ml_dsa87_public_key: pk,
        c2sp_ed25519_public_key: None,
        genesis_anchor: GenesisSnapshotAnchor::greenfield(),
        witnesses: vec![PinnedWitnessKey {
            witness_id: WITNESS_ID.to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: ed25519_public_key_from_seed(&WITNESS_SEED).to_vec(),
        }],
        required_witnesses: 1,
        max_colluding_faults: 0,
    };
    let log_fp = log.log_key_fingerprint();
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Staging,
        global_log: log,
        org_shards: BTreeMap::new(),
    };
    (manifest, log_fp, sk)
}

pub(crate) fn identity_leaf_digest(user_id: &str, resp: &Value) -> Digest {
    let signing_pk = decode_canonical_base64(resp["signingPublicKey"].as_str().unwrap()).unwrap();
    let enc_pk = decode_canonical_base64(resp["encapsulationPublicKey"].as_str().unwrap()).unwrap();
    let canonical = artifact_from_json(&resp["rootIdentityPop"]).unwrap();
    let frame = verify_root_identity_pop(
        &canonical.json,
        &signing_pk,
        &enc_pk,
        RUNTIME_ORIGIN,
        Some(user_id),
    )
    .unwrap()
    .to_transparency_leaf()
    .canonical_frame_bytes()
    .unwrap();
    rfc6962_leaf_hash(&frame)
}

pub(crate) fn build_envelope_json(
    log_fp: &str,
    log_sk: &[u8],
    leaves: &[Digest],
    (size, prev_size, leaf_index): (usize, usize, usize),
    issued_at: &str,
    wit_ts: u64,
) -> Value {
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: LOG_ID.to_owned(),
        tree_size: u64::try_from(size).unwrap(),
        log_root: encode_lower_hex(&rfc6962_merkle_root(&leaves[..size])),
        map_root: None,
        issued_at: issued_at.to_owned(),
        log_key_fingerprint: log_fp.to_owned(),
    };
    let note_body = unsigned.to_c2sp_note_body().unwrap();
    let current = sign_transparency_checkpoint(unsigned, log_sk, &[], true, None).unwrap();
    let mut witnessed = current.clone();
    witnessed.witness_cosignatures.push(
        sign_witness_cosignature_ed25519(WITNESS_ID, &WITNESS_SEED, &note_body, wit_ts).unwrap(),
    );
    let cons: Vec<String> = if prev_size == 0 || prev_size == size {
        Vec::new()
    } else {
        rfc6962_create_consistency_proof(&leaves[..size], u64::try_from(prev_size).unwrap())
            .unwrap()
            .iter()
            .map(|d| encode_lower_hex(d))
            .collect()
    };
    let audit: Vec<String> =
        rfc6962_create_inclusion_proof(&leaves[..size], u64::try_from(leaf_index).unwrap())
            .unwrap()
            .iter()
            .map(|d| encode_lower_hex(d))
            .collect();
    let cur_val: Value = serde_json::from_str(&current.to_canonical_json().unwrap()).unwrap();
    let wit_val: Value = serde_json::from_str(&witnessed.to_canonical_json().unwrap()).unwrap();
    json!({
        "logs": [{
            "logId": LOG_ID,
            "currentCheckpoint": cur_val,
            "witnessedCheckpoint": wit_val,
            "witnessConsistencyProof": [],
            "clientConsistencyProof": cons,
            "clientWitnessConsistencyProof": cons,
            "inclusions": [{
                "leafHash": encode_lower_hex(&leaves[leaf_index]),
                "leafIndex": leaf_index,
                "auditPath": audit,
            }],
        }]
    })
}

pub(crate) fn deliver_verified_import(
    sync: &mut Sync,
    user_id: &str,
    expected_known: (u64, u64),
    response: &Value,
) -> Value {
    let status = sync.call("remoteOrgWorkflow", &import_user(user_id));
    let eff = status["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendHttp")
        .unwrap_or_else(|| panic!("expected sendHttp effect, got {status}"));
    let raw_hdr = eff["headers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|h| {
            h["name"]
                .as_str()
                .is_some_and(|n| n.eq_ignore_ascii_case(KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER))
        })
        .and_then(|h| h["value"].as_str())
        .expect("missing X-Tearleads-Known-Checkpoints header");
    let parsed = parse_known_checkpoints_json(raw_hdr).unwrap();
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].log_id, LOG_ID);
    assert_eq!(
        (parsed[0].seen_tree_size, parsed[0].witnessed_tree_size),
        expected_known
    );
    sync.deliver(eff["requestId"].as_u64().unwrap(), 200, response)
}

pub(crate) fn assert_runtime_post_state(
    sync: &Sync,
    user_id: &str,
    expect_user_pinned: bool,
    expected_tree_size: u64,
    expected_incidents: usize,
) {
    let mut storage = HostStoragePort::new(&sync.host);
    assert_eq!(
        get_trusted_user_identity_pin(&mut storage, RUNTIME_ORIGIN, user_id)
            .unwrap()
            .is_some(),
        expect_user_pinned
    );
    let pin = get_transparency_log_pin(&mut storage, LOG_ID)
        .unwrap()
        .unwrap();
    assert_eq!(
        pin.latest_seen_checkpoint.unsigned.tree_size,
        expected_tree_size
    );
    assert_eq!(
        pin.latest_witnessed_checkpoint
            .as_ref()
            .unwrap()
            .unsigned
            .tree_size,
        expected_tree_size
    );
    let incidents = list_security_incidents(&mut storage, 100).unwrap();
    assert_eq!(incidents.len(), expected_incidents);
    if expected_incidents > 0 {
        assert_eq!(incidents[0].code, "rollback");
        assert_eq!(incidents[0].occurrence_count, 1);
    }
}

pub(crate) fn setup_transparency_runtime(
    seed: u8,
) -> (
    crate::test_host::NativeCallbackHost,
    crate::session_state::WasmEngineState,
    String,
    Vec<u8>,
) {
    let (host, mut state, _) = setup_authed_engine(true);
    let (manifest, log_fp, sk) = make_runtime_manifest(seed);
    state
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(manifest));
    (host, state, log_fp, sk)
}

#[test]
fn runtime_verified_read_forwards_header_and_persists_incidents_and_pins_outside_savepoint() {
    let (host, state, log_fp, sk) = setup_transparency_runtime(0x41);
    let mut sync = Sync { host, state };
    let now_ms = sync.host.now_ms();
    let now_unix = now_ms / 1_000;
    let now_iso = format_epoch_ms_iso(now_ms);

    let (mut alice_resp, _) = identity_answer("u-alice", 0x51);
    let (mut bob_rollback, _) = identity_answer("u-bob", 0x52);
    let (mut carol_stale, _) = identity_answer("u-carol", 0x53);
    let leaves = vec![
        identity_leaf_digest("u-alice", &alice_resp),
        identity_leaf_digest("u-bob", &bob_rollback),
        identity_leaf_digest("u-carol", &carol_stale),
    ];

    // 1. Happy path cold start at tree_size = 2 -> header (0, 0), pins alice + log (2, 2).
    alice_resp["transparencyProof"] =
        build_envelope_json(&log_fp, &sk, &leaves, (2, 0, 0), &now_iso, now_unix);
    let d1 = deliver_verified_import(&mut sync, "u-alice", (0, 0), &alice_resp);
    assert_eq!(d1["lastWorkflowResult"]["ok"], true, "{d1}");
    assert_runtime_post_state(&sync, "u-alice", true, 2, 0);

    // 2. Rollback at tree_size = 1 -> refused, incident SURVIVES outside savepoint (no duplicate!), bob NOT pinned.
    bob_rollback["transparencyProof"] =
        build_envelope_json(&log_fp, &sk, &leaves, (1, 0, 0), &now_iso, now_unix);
    let d2 = deliver_verified_import(&mut sync, "u-bob", (2, 2), &bob_rollback);
    assert_eq!(d2["lastWorkflowResult"]["ok"], false, "{d2}");
    assert_runtime_post_state(&sync, "u-bob", false, 2, 1);

    // 3. Stale witness (> 24h) at tree_size = 3 -> refused, carol NOT pinned, BUT monotonic log pin STILL advances to (3, 3)!
    sync.host.advance_ms(25 * 3_600 * 1_000);
    carol_stale["transparencyProof"] =
        build_envelope_json(&log_fp, &sk, &leaves, (3, 2, 2), &now_iso, now_unix);
    let d3 = deliver_verified_import(&mut sync, "u-carol", (2, 2), &carol_stale);
    assert_eq!(d3["lastWorkflowResult"]["ok"], false, "{d3}");
    assert_runtime_post_state(&sync, "u-carol", false, 3, 1);
}

#[test]
fn credential_reinstall_and_sync_init_handover_preserve_transparency_manifest() {
    use tearleads_core::canonical::StringMap;
    use tearleads_engine::sync::coordinator::SyncEngineConfig;
    use tearleads_engine::sync::mutations::{CallerUnwrapKeys, ContainerMutationAuthor};
    use zeroize::Zeroizing;

    use crate::sync::commands_sync_creds::{
        SyncAuthorInputCore, SyncInstallCredentialsCoreInput, install_credentials_core,
    };
    use crate::sync::proto_sync_helpers::init_sync_runtime_core;

    let (host, mut state, log_fp, sk) = setup_transparency_runtime(0x61);

    let cfg = state.sync.as_ref().unwrap().engine.config().clone();
    let (verify_key, sign_key) = ml_dsa87_keygen(&[0x62; 32]).unwrap();
    let _ = install_credentials_core(
        &host,
        &mut state,
        SyncInstallCredentialsCoreInput {
            author: SyncAuthorInputCore::Explicit(ContainerMutationAuthor {
                organization_id: "org-switched".to_owned(),
                signer_user_id: cfg.user_id.clone(),
                signer_device_id: cfg.device_id.clone(),
                signer_public_key: verify_key,
                signer_secret_key: Zeroizing::new(sign_key),
            }),
            caller_keys: CallerUnwrapKeys::default(),
            user_targets: StringMap::new(),
            group_policies: StringMap::new(),
            signer_public_keys: tearleads_engine::sync::WriterKeyMap::default(),
            known_keks: StringMap::new(),
            runtime_peer_seed: "seed-switched".to_owned(),
        },
    )
    .unwrap();
    let rt = state.sync.as_ref().unwrap();
    assert!(rt.transparency_manifest().is_some());
    assert!(
        rt.executor
            .as_ref()
            .unwrap()
            .transparency_manifest()
            .is_some()
    );

    let mut sync = Sync { host, state };
    let now_ms = sync.host.now_ms();
    let now_iso = format_epoch_ms_iso(now_ms);
    let (mut alice, _) = identity_answer("u-after-switch", 0x63);
    let leaf = identity_leaf_digest("u-after-switch", &alice);

    let bad = deliver_verified_import(&mut sync, "u-after-switch", (0, 0), &alice);
    assert_eq!(bad["lastWorkflowResult"]["ok"], false, "{bad}");

    alice["transparencyProof"] =
        build_envelope_json(&log_fp, &sk, &[leaf], (1, 0, 0), &now_iso, now_ms / 1_000);
    let ok = deliver_verified_import(&mut sync, "u-after-switch", (0, 0), &alice);
    assert_eq!(ok["lastWorkflowResult"]["ok"], true, "{ok}");
    assert_runtime_post_state(&sync, "u-after-switch", true, 1, 0);

    let next_rt = init_sync_runtime_core(
        &mut sync.state,
        SyncEngineConfig {
            api_origin: RUNTIME_ORIGIN.to_owned(),
            ..cfg
        },
        None,
    );
    assert!(next_rt.transparency_manifest().is_some());
}

fn insert_corrupt_transparency_pin(host: &crate::test_host::NativeCallbackHost, log_id: &str) {
    use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};

    let mut storage = HostStoragePort::new(host);
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"INSERT OR REPLACE INTO "transparency_log_pins" (
                log_id, latest_seen_checkpoint_json, latest_witnessed_checkpoint_json,
                unwitnessed_checkpoints_json, updated_at
            ) VALUES (?1, 'not-valid-json', NULL, '[]', '2026-04-01T00:00:00.000Z')"#
                .to_owned(),
            bindings: vec![SqlValue::Text(log_id.to_owned())],
        })
        .unwrap();
}

#[test]
fn parallel_policy_read_settles_and_cleans_up_when_outbound_transparency_prepare_fails() {
    use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json};
    use crate::org::tests_remote_org_history_page::parallel::start_six_group_parallel_fanout;
    use crate::org::tests_remote_org_mutations::ORG_ID;

    // 1. Failure on first dispatch (start_parallel_policy_history_read).
    let (host, mut state, _, _) = setup_transparency_runtime(0x71);
    let manifest = state
        .sync
        .as_ref()
        .unwrap()
        .transparency_manifest()
        .unwrap()
        .clone();
    let log_id = manifest.global_log.log_id.clone();
    insert_corrupt_transparency_pin(&host, &log_id);
    let started = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "loadPolicyHistoryPage",
            "organizationId": ORG_ID,
            "principalType": "organization",
            "principalId": ORG_ID,
            "pinnedStateHash": "a".repeat(64),
        }),
    );
    assert_eq!(
        started["lastWorkflowResult"]["ok"], false,
        "first-dispatch pin failure must immediately return error workflow result: {started}"
    );
    let err1 = started["lastWorkflowResult"]["error"]
        .as_str()
        .unwrap_or_default();
    assert!(
        err1.contains("transparency_log_pins"),
        "first-dispatch error should come from corrupt transparency pin parse: {started}"
    );
    let rt = state.sync.as_ref().unwrap();
    assert!(
        rt.parallel_policy_reads.is_empty(),
        "first-dispatch pin failure must not leak parallel_policy_reads entry"
    );
    assert!(
        !rt.driver.is_http_in_flight(),
        "first-dispatch pin failure must leave no HTTP ops in flight"
    );

    // 2. Failure on later group dispatch (advance_parallel_policy_read via pump_parallel_policy_reads).
    let (host2, mut state2, _fixture, _wf_id, _group_reqs, held_slot) =
        start_six_group_parallel_fanout(true);
    state2
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(manifest));
    insert_corrupt_transparency_pin(&host2, &log_id);
    let held_req_id = held_slot.expect("expected held foreground slot");
    let after_pump = deliver_json(
        &host2,
        &mut state2,
        held_req_id,
        404,
        &json!({ "error": "not found" }),
    );
    let settled = after_pump["cancelledWorkflowResults"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(std::iter::once(&after_pump["lastWorkflowResult"]))
        .find(|wf| wf["operation"] == "loadPolicyHistoryPage" && wf["ok"] == false);
    let settled = settled.unwrap_or_else(|| {
        panic!("later group dispatch pin failure must settle loadPolicyHistoryPage with ok=false: {after_pump}")
    });
    let err2 = settled["error"].as_str().unwrap_or_default();
    assert!(
        err2.contains("transparency_log_pins"),
        "later-dispatch error should come from corrupt transparency pin parse: {settled}"
    );
    let rt2 = state2.sync.as_ref().unwrap();
    assert!(
        rt2.parallel_policy_reads.is_empty(),
        "later group dispatch pin failure must remove parallel_policy_reads entry"
    );
    assert!(
        !rt2.driver.is_http_in_flight(),
        "later group dispatch pin failure must drop all sibling HTTP slots"
    );
}
