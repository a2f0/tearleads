#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{KeyingRefusal, read_artifact};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::{artifact_from_json, hex_lower};

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{call_ok, call_raw, deliver_json};

pub(super) const CLAIM_TOKEN: &str = "claim-pair-rec-0123456789abcdef";
pub(super) const TEST_USER_ID: &str = "11111111-1111-4111-8111-111111111111";

pub(super) fn setup_host(
    user_id: &str,
    authenticated: bool,
) -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "syncInit",
        &json!({
            "apiOrigin": "https://api.tearleads.test",
            "userId": user_id,
            "deviceId": "dev-test",
            "runtimePeerSeed": "peer-seed-pair"
        }),
    );
    if authenticated {
        let _ = call_ok(
            &host,
            &mut state,
            "syncSetSession",
            &json!({
                "userId": user_id,
                "token": "tok-initial",
                "issuedAtMs": 1_775_044_800_000_u64,
                "loginWsTicket": { "ticket": "ws-init", "issuedAtMs": 1_775_044_800_000_u64 }
            }),
        );
    }
    (host, state)
}

#[derive(Default)]
pub(super) struct MockAuthServer {
    user_id: String,
    links: Vec<Value>,
    head: Option<Value>,
    key_envelopes: Value,
    sealed_keyring: Value,
    pairing_seq: u32,
    pairing_id: String,
    status_token: String,
    pending_pairing: Option<Value>,
    completed_pairing: Option<Value>,
    tok_seq: u32,
}

impl MockAuthServer {
    pub(super) fn new(user_id: &str) -> Self {
        Self {
            user_id: user_id.to_owned(),
            key_envelopes: Value::Array(Vec::new()),
            ..Self::default()
        }
    }

    fn handle_auth_and_chain(
        &mut self,
        method: &str,
        url: &str,
        body: &Value,
    ) -> Option<(u16, Value)> {
        if method == "POST" && url.ends_with("/auth/challenge") {
            return Some((200, json!({ "challenge": "a".repeat(64) })));
        }
        if method == "POST" && url.ends_with("/auth/verify") {
            self.tok_seq += 1;
            return Some((
                200,
                json!({
                    "authenticated": true, "userId": self.user_id,
                    "token": format!("secret-tok-{}", self.tok_seq),
                    "wsTicket": format!("secret-ws-{}", self.tok_seq),
                    "organizationId": "org-personal", "rootContainerId": "ctr-root", "isRoot": false
                }),
            ));
        }
        if method == "POST" && url.ends_with("/auth/logout") {
            return Some((200, json!({ "loggedOut": true })));
        }
        if method == "POST" && url.ends_with("/auth/ws-ticket") {
            return Some((200, json!({ "ticket": "ws-live-1" })));
        }
        if method == "GET" && url.contains("/auth/device-states/") {
            let after: u64 = url
                .split_once("afterVersion=")
                .and_then(|(_, r)| r.parse().ok())
                .unwrap_or(0);
            let slice: Vec<Value> = self
                .links
                .iter()
                .filter(|l| l["state"]["version"].as_u64().unwrap_or(0) > after)
                .cloned()
                .collect();
            return Some((200, json!({ "head": self.head, "links": slice })));
        }
        if method == "GET" && url.ends_with("/auth/device-state/keys") {
            return Some((
                200,
                json!({
                    "head": self.head,
                    "keyEnvelopes": self.key_envelopes,
                    "sealedUserKeyring": self.sealed_keyring
                }),
            ));
        }
        if method == "PUT" && url.ends_with("/auth/device-state") {
            let link = body["link"].clone();
            let st_val = &link["state"];
            let art = artifact_from_json(st_val).unwrap();
            let state_hash = read_artifact(Some(&art), "state", |v| {
                let (st, _) = UserDeviceState::normalize_signed(v)?;
                Ok::<_, KeyingRefusal>(hex_lower(&st.hash()?))
            })
            .unwrap()
            .unwrap();
            let head = json!({ "userId": st_val["userId"], "version": st_val["version"], "stateHash": state_hash });
            self.links.push(link);
            self.head = Some(head.clone());
            self.key_envelopes = body["keyEnvelopes"].clone();
            self.sealed_keyring = body["sealedUserKeyring"].clone();
            return Some((200, json!({ "head": head })));
        }
        None
    }

    fn handle_pairing(&mut self, method: &str, url: &str, body: &Value) -> Option<(u16, Value)> {
        if method == "POST" && url.ends_with("/auth/device-pairing") {
            self.pairing_seq += 1;
            self.pairing_id = format!("{:032x}", self.pairing_seq);
            self.status_token = format!("{:064x}", self.pairing_seq);
            self.pending_pairing = Some(body.clone());
            self.completed_pairing = None;
            return Some((
                201,
                json!({ "pairingId": self.pairing_id, "statusToken": self.status_token, "expiresAt": "2026-06-01T00:10:00.000Z" }),
            ));
        }
        if method == "POST" && url.ends_with("/complete") {
            self.completed_pairing = Some(json!({
                "pairingId": self.pairing_id, "status": "completed", "expiresAt": "2026-06-01T00:10:00.000Z",
                "userId": body["userId"], "rootSigningPublicKey": body["rootSigningPublicKey"],
                "rootRecoveryPublicKey": body["rootRecoveryPublicKey"],
                "headStateHash": body["headStateHash"], "approvalTag": body["approvalTag"],
            }));
            return Some((
                200,
                json!({ "pairingId": self.pairing_id, "status": "completed" }),
            ));
        }
        if method == "GET" && url.ends_with("/status") {
            return Some((
                200,
                self.completed_pairing.clone().unwrap_or_else(|| {
                    json!({ "pairingId": self.pairing_id, "status": "pending", "expiresAt": "2026-06-01T00:10:00.000Z" })
                }),
            ));
        }
        if method == "GET" && url.contains("/auth/device-pairing/") {
            let req = self.pending_pairing.as_ref().unwrap();
            return Some((
                200,
                json!({
                    "pairingId": self.pairing_id, "deviceId": req["deviceId"],
                    "signingPublicKey": req["signingPublicKey"],
                    "encapsulationPublicKey": req["encapsulationPublicKey"],
                    "sealedDescriptor": req["sealedDescriptor"], "selfSignature": req["selfSignature"],
                    "expiresAt": "2026-06-01T00:10:00.000Z"
                }),
            ));
        }
        None
    }

    fn handle(&mut self, method: &str, url: &str, body: &Value) -> (u16, Value) {
        self.handle_auth_and_chain(method, url, body)
            .or_else(|| self.handle_pairing(method, url, body))
            .unwrap_or_else(|| panic!("unexpected HTTP route: {method} {url}"))
    }
}

pub(super) fn drive_workflow(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    mut status: Value,
) -> Value {
    let mut captured_wf: Option<Value> = None;
    for _ in 0..32 {
        if captured_wf.is_none() && !status["lastWorkflowResult"].is_null() {
            captured_wf = Some(status["lastWorkflowResult"].clone());
        }
        let Some(req_id) = status.get("pendingHttpRequestId").and_then(Value::as_u64) else {
            if let Some(wf) = captured_wf {
                status["lastWorkflowResult"] = wf;
            }
            return status;
        };
        let eff = status["effects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["type"] == "sendHttp" && e["requestId"].as_u64() == Some(req_id))
            .unwrap_or_else(|| panic!("expected matching sendHttp effect, got {status}"));
        let method = eff["method"].as_str().unwrap();
        let url = eff["url"].as_str().unwrap();
        let body: Value = eff["bodyBase64"].as_str().map_or(Value::Null, |b| {
            let raw = decode_canonical_base64(b).unwrap();
            serde_json::from_slice(&raw).unwrap_or(Value::Null)
        });
        let (code, resp_json) = server.handle(method, url, &body);
        status = deliver_json(host, state, req_id, code, &resp_json);
    }
    panic!("workflow exceeded 32 HTTP steps");
}

struct PairingApprovalSpec<'a> {
    root_verify_b64: &'a str,
    root_encap_b64: &'a str,
    label: &'a str,
    actor: Value,
}

fn pair_new_device(
    approver_host: &NativeCallbackHost,
    approver_state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    spec: &PairingApprovalSpec<'_>,
) -> (NativeCallbackHost, WasmEngineState) {
    let (init_host, mut init_state) = setup_host(TEST_USER_ID, false);
    let started_raw = call_ok(
        &init_host,
        &mut init_state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "startDevicePairing",
            "claimToken": CLAIM_TOKEN,
            "descriptor": { "platform": "web", "os": "macOS" }
        }),
    );
    let started = drive_workflow(&init_host, &mut init_state, server, started_raw);
    let swf = &started["lastWorkflowResult"];
    assert_eq!(swf["ok"], true);
    assert!(swf["data"].get("pairingToken").is_none());
    let claimed = call_ok(
        &init_host,
        &mut init_state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": swf["requestId"].as_u64().unwrap(), "claimToken": CLAIM_TOKEN }),
    );
    let pair_tok = claimed["data"]["pairingToken"].as_str().unwrap().to_owned();
    let pair_id = swf["data"]["pairingId"].as_str().unwrap().to_owned();

    let ins_raw = call_ok(
        approver_host,
        approver_state,
        "remoteAuthWorkflow",
        &json!({ "operation": "inspectDevicePairing", "pairingToken": pair_tok }),
    );
    let inspected = drive_workflow(approver_host, approver_state, server, ins_raw);
    assert_eq!(inspected["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        inspected["lastWorkflowResult"]["data"]["descriptor"]["platform"],
        "web"
    );

    let app_raw = call_ok(
        approver_host,
        approver_state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "approveDevicePairing",
            "pairingId": pair_id,
            "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": spec.root_verify_b64,
            "rootRecoveryPublicKeyBase64": spec.root_encap_b64,
            "label": spec.label,
            "actor": spec.actor,
        }),
    );
    let approved = drive_workflow(approver_host, approver_state, server, app_raw);
    assert_eq!(approved["lastWorkflowResult"]["ok"], true, "{approved}");

    let poll_raw = call_ok(
        &init_host,
        &mut init_state,
        "remoteAuthWorkflow",
        &json!({ "operation": "pollDevicePairingStatus", "pairingId": pair_id }),
    );
    let polled = drive_workflow(&init_host, &mut init_state, server, poll_raw);
    assert_eq!(polled["lastWorkflowResult"]["data"]["status"], "approved");

    let missing_ct = call_raw(
        &init_host,
        &mut init_state,
        "remoteAuthWorkflow",
        &json!({ "operation": "finishDevicePairing", "pairingId": pair_id }),
    );
    assert_eq!(missing_ct["ok"], false);
    assert_eq!(missing_ct["code"], "invalid_params");

    let fin_raw = call_ok(
        &init_host,
        &mut init_state,
        "remoteAuthWorkflow",
        &json!({ "operation": "finishDevicePairing", "pairingId": pair_id, "claimToken": CLAIM_TOKEN }),
    );
    let finished = drive_workflow(&init_host, &mut init_state, server, fin_raw);
    let fwf = &finished["lastWorkflowResult"];
    assert_eq!(fwf["ok"], true, "{fwf}");
    assert_eq!(fwf["sensitiveResultAvailable"], true);
    assert!(fwf["data"].get("token").is_none());
    assert_eq!(finished["authenticated"], true);
    let claimed_fin = call_ok(
        &init_host,
        &mut init_state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": fwf["requestId"].as_u64().unwrap(), "claimToken": CLAIM_TOKEN }),
    );
    assert!(
        claimed_fin["data"]["token"]
            .as_str()
            .unwrap()
            .starts_with("secret-tok-")
    );
    let mut storage = HostStoragePort::new(&init_host);
    let row = get_user_device_enrollment(&mut storage, "https://api.tearleads.test", TEST_USER_ID)
        .unwrap()
        .unwrap();
    assert_eq!(row.status, DeviceEnrollmentStatus::Enrolled);
    (init_host, init_state)
}

#[test]
fn remote_auth_device_pairing_full_round_trip_root_and_enrolled_device_approvers() {
    let (verify_key, sign_key) = ml_dsa87_keygen(&[0x41_u8; 32]).unwrap();
    let (encap_key, decap_key) = ml_kem1024_keygen(&[0x42_u8; 64]).unwrap();
    let root_verify_b64 = encode_canonical_base64(&verify_key);
    let root_encap_b64 = encode_canonical_base64(&encap_key);
    let mut server = MockAuthServer::new(TEST_USER_ID);

    let (root_host, mut root_state) = setup_host(TEST_USER_ID, true);
    let _ = call_ok(
        &root_host,
        &mut root_state,
        "setIdentityAccountBinding",
        &json!({
            "identityTrustDomain": "https://api.tearleads.test",
            "userId": TEST_USER_ID,
            "signingPublicKeyBase64": root_verify_b64,
            "encapsulationPublicKeyBase64": root_encap_b64,
            "provenance": "self"
        }),
    );
    let enroll_raw = call_ok(
        &root_host,
        &mut root_state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "enrollDevice",
            "userId": TEST_USER_ID,
            "signingPublicKeyBase64": root_verify_b64,
            "signingSecretKeyBase64": encode_canonical_base64(&sign_key),
            "recoveryPublicKeyBase64": root_encap_b64,
            "recoverySecretKeyBase64": encode_canonical_base64(&decap_key),
            "label": "Founder Root",
        }),
    );
    let enrolled0 = drive_workflow(&root_host, &mut root_state, &mut server, enroll_raw);
    assert_eq!(enrolled0["lastWorkflowResult"]["ok"], true);

    // 1) Root approves first paired device.
    let (first_host, mut first_state) = pair_new_device(
        &root_host,
        &mut root_state,
        &mut server,
        &PairingApprovalSpec {
            root_verify_b64: &root_verify_b64,
            root_encap_b64: &root_encap_b64,
            label: "First Paired Device",
            actor: json!({
                "kind": "root",
                "signingPublicKeyBase64": root_verify_b64,
                "signingSecretKeyBase64": encode_canonical_base64(&sign_key),
                "recoveryPublicKeyBase64": root_encap_b64,
                "recoverySecretKeyBase64": encode_canonical_base64(&decap_key),
            }),
        },
    );

    // 2) First paired device approves second device using actor: { kind: "enrolledDevice" }.
    let _second = pair_new_device(
        &first_host,
        &mut first_state,
        &mut server,
        &PairingApprovalSpec {
            root_verify_b64: &root_verify_b64,
            root_encap_b64: &root_encap_b64,
            label: "Second Paired Device",
            actor: json!({ "kind": "enrolledDevice" }),
        },
    );

    // 3) Verify deviceStateRead tracks headKeyEpoch + active epoch KEM key across rotation.
    assert_device_state_read_tracks_key_epoch_rotation(
        &root_host,
        &mut root_state,
        &mut server,
        (
            &root_verify_b64,
            &encode_canonical_base64(&sign_key),
            &root_encap_b64,
            &encode_canonical_base64(&decap_key),
        ),
    );
}

fn assert_device_state_read_tracks_key_epoch_rotation(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    keys: (&str, &str, &str, &str),
) {
    let (v_b64, s_b64, e_b64, d_b64) = keys;
    let read_req = json!({
        "operation": "deviceStateRead", "userId": TEST_USER_ID,
        "rootSigningPublicKeyBase64": v_b64, "rootRecoveryPublicKeyBase64": e_b64,
    });
    let r1 = call_ok(host, state, "remoteAuthWorkflow", &read_req);
    let d1 = drive_workflow(host, state, server, r1)["lastWorkflowResult"]["data"].clone();
    assert_eq!(d1["present"], true);
    assert_eq!(d1["headKeyEpoch"], 1);
    let ep1_pk = d1["headUserEncryptionPublicKey"].as_str().unwrap();
    let ep1_fp = d1["headUserEncryptionKeyFingerprint"].as_str().unwrap();
    assert_ne!(ep1_pk, "");
    assert_eq!(ep1_fp.len(), 64);

    let rot = call_ok(
        host,
        state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "rotateDeviceKeyEpoch", "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": v_b64, "rootRecoveryPublicKeyBase64": e_b64,
            "actor": {
                "kind": "root", "signingPublicKeyBase64": v_b64, "signingSecretKeyBase64": s_b64,
                "recoveryPublicKeyBase64": e_b64, "recoverySecretKeyBase64": d_b64,
            },
        }),
    );
    assert_eq!(
        drive_workflow(host, state, server, rot)["lastWorkflowResult"]["data"]["keyEpoch"],
        2
    );

    let r2 = call_ok(host, state, "remoteAuthWorkflow", &read_req);
    let d2 = drive_workflow(host, state, server, r2)["lastWorkflowResult"]["data"].clone();
    assert_eq!(d2["headKeyEpoch"], 2);
    assert_ne!(d2["headUserEncryptionPublicKey"].as_str().unwrap(), ep1_pk);
    assert_ne!(
        d2["headUserEncryptionKeyFingerprint"].as_str().unwrap(),
        ep1_fp
    );
}
