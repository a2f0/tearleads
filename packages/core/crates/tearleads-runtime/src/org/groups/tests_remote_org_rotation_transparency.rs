//! End-to-end runtime test driving real `flushPersonalOrgRotation` with
//! `includeAllMembers: true`, a rolled-back transparency proof for one member
//! (swallowed via `shared_org_rotation_members::refuse_member`), and a further
//! yielding member request before the workflow commits (`#3771`).

use std::collections::BTreeMap;

use tearleads_client::ports::{HttpMethod, SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::transparency::{
    Digest, PrincipalPolicyHeadLeaf, TransparencyLeaf, rfc6962_leaf_hash,
};
use tearleads_engine::sync::auth::fetch_and_pin_user_identity;
use tearleads_engine::transparency::{
    classify_transparency_route, extract_transparency_obligation,
};

use super::recipients::policy_of;
use super::*;
use crate::auth::tests_remote_auth_ops::start_app;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, format_epoch_ms_iso};
use crate::org::tests_verified_read_transparency::{
    LOG_ID, build_envelope_json, identity_leaf_digest, make_runtime_manifest,
};
use crate::sync::step_http_port::StepHttpPort;
use crate::sync::sync_runtime::shared_org_rotation_retry::{
    seed_admin_requester_for, seed_directory_user,
};
use crate::sync::tests_http_slot_races::identity_answer;

const ALICE_ID: &str = "33333333-3333-4333-8333-333333333333";
const CAROL_ID: &str = "66666666-6666-4666-8666-666666666666";

fn clear_user_pins(host: &NativeCallbackHost, user_id: &str) {
    let mut storage = HostStoragePort::new(host);
    for sql in [
        r#"DELETE FROM "trusted_user_identity_pins" WHERE user_id = ?1"#,
        r#"DELETE FROM "organization_observed_identity_pins" WHERE user_id = ?1"#,
        r#"DELETE FROM "user_device_chain_checkpoints" WHERE user_id = ?1"#,
    ] {
        let _ = storage
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: vec![SqlValue::Text(user_id.to_owned())],
            })
            .unwrap();
    }
}

struct SharedRotationTransparencyFixture {
    host: NativeCallbackHost,
    state: WasmEngineState,
    alice: TestKeys,
    alice_devices: Value,
    carol_devices: Value,
    bob_id_resp: Value,
    carol_id_resp: Value,
    log_fp: String,
    log_sk: Vec<u8>,
    now_iso: String,
    now_unix: u64,
    leaves: Vec<Digest>,
    leaf_preimages: Vec<Option<String>>,
    alice_dev_idx: usize,
    carol_dev_idx: usize,
    policy_indices: BTreeMap<String, usize>,
}

impl SharedRotationTransparencyFixture {
    fn prove_at_live(&self, mut body: Value, leaf_idx: usize) -> Value {
        let live_tree_size = usize::try_from(
            get_transparency_log_pin(&mut HostStoragePort::new(&self.host), LOG_ID)
                .unwrap()
                .unwrap()
                .latest_seen_checkpoint
                .unsigned
                .tree_size,
        )
        .unwrap();
        let tree_size = live_tree_size.max(leaf_idx + 1);
        let mut env = build_envelope_json(
            &self.log_fp,
            &self.log_sk,
            &self.leaves,
            (tree_size, live_tree_size, leaf_idx),
            &self.now_iso,
            self.now_unix,
        );
        if let Some(preimage) = self.leaf_preimages[leaf_idx].as_ref() {
            env["logs"][0]["inclusions"][0]["canonicalLeafJson"] = json!(preimage);
        }
        body["transparencyProof"] = env;
        body
    }
}

fn single_route_leaf_digest(path: &str, resp: &Value) -> Digest {
    let route = classify_transparency_route(HttpMethod::Get, path).unwrap();
    let ob = extract_transparency_obligation(route, path, None, resp, None).unwrap();
    let frame = ob.required_leaves[0].canonical_frame_bytes().unwrap();
    rfc6962_leaf_hash(&frame)
}

fn seed_initial_transparency_pin(
    host: &NativeCallbackHost,
    state: &WasmEngineState,
    seed_user: &Value,
    now_ms: u64,
    now_iso: &str,
) {
    let mut storage = HostStoragePort::new(host);
    let clock = FixedClock(now_ms);
    let mut http = StepHttpPort::replay(Ok(tearleads_client::ports::HttpResponse {
        status: 200,
        headers: vec![tearleads_client::ports::HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(seed_user).unwrap(),
    }));
    let mut client = state
        .sync
        .as_ref()
        .unwrap()
        .build_step_sync_client(&mut http, &clock)
        .unwrap();
    let _ = fetch_and_pin_user_identity(
        &mut storage,
        &mut client,
        "u-rot-seed",
        IdentityPinProvenance::Link,
        now_iso,
    )
    .unwrap();
}

fn collect_policy_leaves(
    host: &NativeCallbackHost,
    policies: [&Value; 3],
    leaves: &mut Vec<Digest>,
    preimages: &mut Vec<Option<String>>,
) -> BTreeMap<String, usize> {
    let mut policy_indices = BTreeMap::new();
    for policy in policies {
        let head = compute_authored_policy_head(policy).unwrap();
        let pid = head.principal_id.as_str();
        let served = policy_of(host, pid);
        let cur = &served["currentState"];
        let ptype = match cur["principalType"].as_str().unwrap() {
            "organization" => ManagedPrincipalKind::Organization,
            _ => ManagedPrincipalKind::Group,
        };
        let leaf = TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
            organization_id: ORG_ID.to_owned(),
            principal_type: ptype,
            principal_id: pid.to_owned(),
            policy_version: cur["version"].as_u64().unwrap(),
            prev_hash: cur["prevStateHash"].as_str().map(str::to_owned),
            state_hash: cur["stateHash"].as_str().unwrap().to_owned(),
            key_epoch: cur["keyEpoch"].as_u64().unwrap(),
            key_fingerprint: cur["keyFingerprint"].as_str().unwrap().to_owned(),
        });
        let idx = leaves.len();
        leaves.push(rfc6962_leaf_hash(&leaf.canonical_frame_bytes().unwrap()));
        preimages.push(Some(
            tearleads_core::keying::canonical_text(leaf.draft()).unwrap(),
        ));
        let _ = policy_indices.insert(pid.to_owned(), idx);
    }
    policy_indices
}

fn seed_org_directory_and_credentials(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    alice: &TestKeys,
    bob: &TestKeys,
    carol: &TestKeys,
    policies: [&Value; 3],
) {
    for policy in policies {
        cache_policy(host, policy);
    }
    seed_admin_requester_for(host, ORG_ID, ALICE_ID);
    for (idx, (uid, keys)) in [(BOB_ID, bob), (CAROL_ID, carol)].into_iter().enumerate() {
        let enc_fp = hex_lower(&sha256_bytes(&keys.recovery_key));
        seed_directory_user(
            host,
            ORG_ID,
            uid,
            i64::try_from(idx).unwrap(),
            &keys.signing_fp,
            &enc_fp,
        );
    }
    let mut req = live_actor(alice, ORG_ID).credentials_proto("seed");
    let author = req.author.as_mut().unwrap();
    ALICE_ID.clone_into(&mut author.signer_user_id);
    author.signer_device_id = Some("dev-1".to_owned());
    let _ = crate::test_host::sync_install_credentials_proto(host, state, &req);
}

fn setup_shared_rotation_transparency_fixture() -> SharedRotationTransparencyFixture {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = start_app(&host, ALICE_ID, true);

    let mut alice = gen_keys(0x81);
    let (alice_devices, alice_hash) = alice.first_device(ALICE_ID, alice.epoch_secret[0]);
    alice.device_hash = alice_hash;
    let bob = bobs_keys();
    let mut carol = gen_keys(0x95);
    let (carol_devices, carol_hash) = carol.first_device(CAROL_ID, carol.epoch_secret[0]);
    carol.device_hash = carol_hash;
    carol.verify_as(&host, CAROL_ID);

    let fx = fixture_for(
        &host,
        ALICE_ID,
        alice,
        &[
            bob.group_member(BOB_ID, "member"),
            carol.group_member(CAROL_ID, "member"),
        ],
    );
    let policies = [&fx.admins, &fx.members.request_json, &fx.directory];
    seed_org_directory_and_credentials(&host, &mut state, &fx.alice, &bob, &carol, policies);

    let (manifest, log_fp, sk) = make_runtime_manifest(0x97);
    let now_ms = host.now_ms();
    let (now_unix, now_iso) = (now_ms / 1_000, format_epoch_ms_iso(now_ms));
    state
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(manifest));

    let (mut seed_user, _) = identity_answer("u-rot-seed", 0x98);
    let (mut bob_id_resp, mut carol_id_resp) = (bob.identity(BOB_ID), carol.identity(CAROL_ID));
    let mut leaves = vec![
        identity_leaf_digest(BOB_ID, &bob_id_resp),
        identity_leaf_digest("u-rot-seed", &seed_user),
    ];
    let mut leaf_preimages: Vec<Option<String>> = vec![None, None];
    let alice_dev_idx = leaves.len();
    leaves.push(single_route_leaf_digest(
        &format!("/auth/device-states/{ALICE_ID}"),
        &alice_devices,
    ));
    leaf_preimages.push(None);
    let policy_indices = collect_policy_leaves(&host, policies, &mut leaves, &mut leaf_preimages);
    let seed_tree_size = leaves.len();
    let carol_id_idx = leaves.len();
    leaves.push(identity_leaf_digest(CAROL_ID, &carol_id_resp));
    leaf_preimages.push(None);
    let carol_dev_idx = leaves.len();
    leaves.push(single_route_leaf_digest(
        &format!("/auth/device-states/{CAROL_ID}"),
        &carol_devices,
    ));
    leaf_preimages.push(None);
    let full_size = leaves.len();

    seed_user["transparencyProof"] = build_envelope_json(
        &log_fp,
        &sk,
        &leaves,
        (seed_tree_size, 0, 1),
        &now_iso,
        now_unix,
    );
    seed_initial_transparency_pin(&host, &state, &seed_user, now_ms, &now_iso);

    bob_id_resp["transparencyProof"] =
        build_envelope_json(&log_fp, &sk, &leaves, (1, 0, 0), &now_iso, now_unix);
    carol_id_resp["transparencyProof"] = build_envelope_json(
        &log_fp,
        &sk,
        &leaves,
        (full_size, seed_tree_size, carol_id_idx),
        &now_iso,
        now_unix,
    );
    clear_user_pins(&host, BOB_ID);
    clear_user_pins(&host, CAROL_ID);

    SharedRotationTransparencyFixture {
        host,
        state,
        alice: fx.alice,
        alice_devices,
        carol_devices,
        bob_id_resp,
        carol_id_resp,
        log_fp,
        log_sk: sk,
        now_iso,
        now_unix,
        leaves,
        leaf_preimages,
        alice_dev_idx,
        carol_dev_idx,
        policy_indices,
    }
}

#[test]
fn flush_shared_org_rotation_persists_swallowed_member_violation_across_yield_and_commit() {
    let mut rt = setup_shared_rotation_transparency_fixture();
    let mut step = call_ok(
        &rt.host,
        &mut rt.state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "flushPersonalOrgRotation",
            "organizationId": ORG_ID,
            "userId": ALICE_ID,
            "rootSigningPublicKeyBase64": encode_canonical_base64(&rt.alice.verify_key),
            "rootRecoveryPublicKeyBase64": encode_canonical_base64(&rt.alice.recovery_key),
            "actor": {
                "kind": "root",
                "signingPublicKeyBase64": encode_canonical_base64(&rt.alice.verify_key),
                "signingSecretKeyBase64": encode_canonical_base64(&rt.alice.sign_key),
                "recoveryPublicKeyBase64": encode_canonical_base64(&rt.alice.recovery_key),
                "recoverySecretKeyBase64": encode_canonical_base64(&rt.alice.decap_key),
            },
            "includeAllMembers": true,
        }),
    );

    let (mut saw_bob_identity, mut saw_request_after_bob) = (false, false);
    for _ in 0..24 {
        if step["activeHttpRequestIds"] == json!([]) {
            break;
        }
        let (id, _, url, _) = first_http(&step);
        let path = url.split('?').next().unwrap();
        if saw_bob_identity {
            saw_request_after_bob = true;
        }
        let answer = if path.ends_with(&format!("/auth/device-states/{ALICE_ID}")) {
            rt.prove_at_live(rt.alice_devices.clone(), rt.alice_dev_idx)
        } else if path.ends_with(&format!("/auth/device-states/{CAROL_ID}")) {
            rt.prove_at_live(rt.carol_devices.clone(), rt.carol_dev_idx)
        } else if path.ends_with(&format!("/auth/user-identity/{BOB_ID}")) {
            saw_bob_identity = true;
            rt.bob_id_resp.clone()
        } else if path.ends_with(&format!("/auth/user-identity/{CAROL_ID}")) {
            rt.carol_id_resp.clone()
        } else if let Some(prefix) = path.strip_suffix("/policy") {
            let principal_id = prefix.rsplit('/').next().unwrap();
            let leaf_idx = rt.policy_indices[principal_id];
            rt.prove_at_live(policy_of(&rt.host, principal_id), leaf_idx)
        } else if path.ends_with("/containers/accessible-direct-shares") {
            json!({ "containers": [] })
        } else {
            panic!("unexpected request during flushPersonalOrgRotation: {url}");
        };
        step = deliver_json(&rt.host, &mut rt.state, id, 200, &answer);
    }

    assert!(
        saw_bob_identity,
        "expected GET /auth/user-identity/{BOB_ID}"
    );
    assert!(
        saw_request_after_bob,
        "expected further yielding request after Bob's swallowed violation"
    );
    assert_eq!(step["lastWorkflowResult"]["ok"], true, "{step}");

    let incidents = list_security_incidents(&mut HostStoragePort::new(&rt.host), 20).unwrap();
    assert_eq!(
        (
            incidents.len(),
            incidents.first().map(|i| i.code.as_str()),
            incidents.first().map(|i| i.occurrence_count),
        ),
        (1, Some("rollback"), Some(1)),
        "swallowed shared-org member rollback must persist exactly one durable incident: {incidents:?}"
    );
    let effects = step["effects"].as_array().unwrap();
    assert!(
        effects.iter().any(|fx| {
            fx["type"] == "invalidateSlices" && fx.to_string().contains("\"system-monitor\"")
        }),
        "expected system-monitor slice invalidation: {step}"
    );
}
