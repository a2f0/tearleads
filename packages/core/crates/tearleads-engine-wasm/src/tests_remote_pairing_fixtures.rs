//! Auth server double and root enrollment shared by device tests.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{KeyingRefusal, read_artifact};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::auth::device_enrollment::{encode_key_epoch_secrets, self_pin_root_identity};
use tearleads_engine::auth::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, DeviceStateSigner, author_user_device_state,
    generate_user_device_keys,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::{artifact_from_json, hex_lower};
use zeroize::Zeroizing;

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{call_ok, deliver_json};

pub(crate) const TEST_USER_ID: &str = "11111111-1111-4111-8111-111111111111";

/// Base64 root keys of [`TEST_USER_ID`].
pub(crate) struct RootKeys {
    pub(crate) verify: String,
    pub(crate) sign: String,
    pub(crate) encap: String,
    pub(crate) decap: String,
}

impl RootKeys {
    pub(crate) fn new() -> Self {
        let (verify, sign) = ml_dsa87_keygen(&[0x41_u8; 32]).unwrap();
        let (encap, decap) = ml_kem1024_keygen(&[0x42_u8; 64]).unwrap();
        Self {
            verify: encode_canonical_base64(&verify),
            sign: encode_canonical_base64(&sign),
            encap: encode_canonical_base64(&encap),
            decap: encode_canonical_base64(&decap),
        }
    }
}

/// Registers the founding genesis (v1) device directly in `host`'s database
/// and `server`, mirroring production `POST /auth/register`.
fn register_genesis_device(
    host: &NativeCallbackHost,
    server: &mut MockAuthServer,
    keys: &RootKeys,
) {
    let origin = "https://api.tearleads.test";
    let now_iso = "2026-04-01T12:00:00.000Z";
    let verify_key = decode_canonical_base64(&keys.verify).unwrap();
    let signing_secret = Zeroizing::new(decode_canonical_base64(&keys.sign).unwrap());
    let recovery_public = decode_canonical_base64(&keys.encap).unwrap();
    let mut rng = HostRng::new(host);
    let device_keys = generate_user_device_keys(&mut rng).unwrap();
    let mut epoch1_secret = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *epoch1_secret).unwrap();
    let add_spec = AuthoredDeviceSpec {
        device_id: &device_keys.device_id,
        signing_public_key: &device_keys.signing_public_key,
        encapsulation_public_key: &device_keys.encapsulation_public_key,
        label: Some("Founder Root"),
        descriptor: None,
    };
    let empty_labels = tearleads_core::canonical::StringMap::new();
    let authored = author_user_device_state(
        &PureRustBulkCrypto,
        &mut rng,
        &AuthorDeviceStateInput {
            user_id: TEST_USER_ID,
            root_signing_public_key: &verify_key,
            root_recovery_public_key: &recovery_public,
            previous: None,
            add_devices: &[add_spec],
            remove_device_ids: &[],
            update_device_labels: &empty_labels,
            update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
            key_epoch_secrets: &[*epoch1_secret],
            signer: DeviceStateSigner::Root {
                signing_secret_key: &signing_secret,
            },
            signed_at: now_iso,
        },
    )
    .unwrap();
    let (status, _) = server
        .handle_auth_and_chain("PUT", "/auth/device-state", &authored.bundle_json)
        .unwrap();
    assert_eq!(status, 200);
    let mut storage = HostStoragePort::new(host);
    let _ = self_pin_root_identity(
        &mut storage,
        origin,
        TEST_USER_ID,
        &verify_key,
        &recovery_public,
        now_iso,
    )
    .unwrap();
    let checkpoint = UserDeviceChainCheckpoint {
        identity_trust_domain: origin.to_owned(),
        user_id: TEST_USER_ID.to_owned(),
        root_signing_key_fingerprint: authored.head_state.root_signing_key_fingerprint.clone(),
        root_recovery_key_fingerprint: authored.head_state.root_recovery_key_fingerprint.clone(),
        version: i64::from(authored.version),
        state_hash: authored.state_hash.clone(),
        updated_at: now_iso.to_owned(),
    };
    let _ = advance_user_device_chain_checkpoint(&mut storage, &checkpoint).unwrap();
    let row = UserDeviceEnrollment {
        identity_trust_domain: origin.to_owned(),
        user_id: TEST_USER_ID.to_owned(),
        status: DeviceEnrollmentStatus::Enrolled,
        device_id: device_keys.device_id,
        signing_public_key: encode_canonical_base64(&device_keys.signing_public_key),
        signing_private_key: encode_canonical_base64(&device_keys.signing_secret_key),
        encapsulation_public_key: encode_canonical_base64(&device_keys.encapsulation_public_key),
        encapsulation_secret_key: encode_canonical_base64(&device_keys.encapsulation_secret_key),
        key_epoch_secrets: encode_key_epoch_secrets(&[*epoch1_secret]).unwrap(),
        chain_version: i64::from(authored.version),
        chain_state_hash: authored.state_hash,
        updated_at: now_iso.to_owned(),
    };
    let _ = save_user_device_enrollment(&mut storage, &row, false).unwrap();
}

/// Enrolls the root device of [`TEST_USER_ID`] with `server`.
pub(crate) fn enroll_root(
    server: &mut MockAuthServer,
    keys: &RootKeys,
) -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = setup_host(TEST_USER_ID, true);
    // Each install makes device keys of its own.
    host.start_rng_at(1 + server.installs * 1_000_000);
    server.installs += 1;
    let _ = call_ok(
        &host,
        &mut state,
        "setIdentityAccountBinding",
        &json!({
            "identityTrustDomain": "https://api.tearleads.test",
            "userId": TEST_USER_ID,
            "signingPublicKeyBase64": keys.verify,
            "encapsulationPublicKeyBase64": keys.encap,
            "provenance": "self"
        }),
    );
    if server.links.is_empty() {
        register_genesis_device(&host, server, keys);
    } else {
        enroll_device(&host, &mut state, server, keys);
    }
    (host, state)
}

/// Enrolls the install with the root keys, as its first device or a new one.
pub(crate) fn enroll_device(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    keys: &RootKeys,
) {
    let started = call_ok(
        host,
        state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "enrollDevice",
            "userId": TEST_USER_ID,
            "signingPublicKeyBase64": keys.verify,
            "signingSecretKeyBase64": keys.sign,
            "recoveryPublicKeyBase64": keys.encap,
            "recoverySecretKeyBase64": keys.decap,
            "label": "Founder Root",
        }),
    );
    let enrolled = drive_workflow(host, state, server, started);
    assert_eq!(enrolled["lastWorkflowResult"]["ok"], true);
}

pub(crate) fn setup_host(
    user_id: &str,
    authenticated: bool,
) -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    start_sync(&host, &mut state, user_id, "dev-test", authenticated);
    (host, state)
}

/// Starts the sync engine as `device_id`.
pub(crate) fn start_sync(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    user_id: &str,
    device_id: &str,
    authenticated: bool,
) {
    let _ = call_ok(
        host,
        state,
        "syncInit",
        &json!({
            "apiOrigin": "https://api.tearleads.test",
            "userId": user_id,
            "deviceId": device_id,
            "runtimePeerSeed": "peer-seed-pair"
        }),
    );
    if authenticated {
        let _ = call_ok(
            host,
            state,
            "syncSetSession",
            &json!({
                "userId": user_id,
                "token": "tok-initial",
                "issuedAtMs": 1_775_044_800_000_u64,
                "loginWsTicket": { "ticket": "ws-init", "issuedAtMs": 1_775_044_800_000_u64 }
            }),
        );
    }
}

#[derive(Clone, Default)]
pub(crate) struct MockAuthServer {
    user_id: String,
    /// Seeds the keys of the next install that enrolls.
    pub(crate) installs: u64,
    pub(crate) links: Vec<Value>,
    pub(crate) head: Option<Value>,
    /// Bodies of the leave requests that were filed.
    pub(crate) leave_requests: Vec<Value>,
    key_envelopes: Value,
    sealed_keyring: Value,
    pairing_seq: u32,
    pairing_id: String,
    status_token: String,
    pending_pairing: Option<Value>,
    completed_pairing: Option<Value>,
    tok_seq: u32,
    /// Bodies of `POST /organizations`.
    pub(crate) created_organizations: Vec<Value>,
    /// Sent in place of a device's key epochs.
    pub(crate) key_answer: Option<(u16, Value)>,
}

impl MockAuthServer {
    pub(crate) fn new(user_id: &str) -> Self {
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
                    "organizationId": "org-personal", "rootContainerId": "ctr-root", "isRoot": false,
                    "userDeviceHead": self.head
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
            if self.key_answer.is_some() {
                return self.key_answer.clone();
            }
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

    /// Refuses an older user key, as the API does, and is down for any other. Unlike
    /// the API, it does not ask first whether the device was removed.
    fn create_organization(&mut self, body: &Value) -> (u16, Value) {
        self.created_organizations.push(body.clone());
        let newest = &self.links.last().unwrap()["state"]["keyEpoch"];
        let envelopes = &body["initialAdminGroup"]["initialGroupPolicy"]["memberEnvelopes"];
        if envelopes[0]["userKeyEpoch"].as_u64() == newest.as_u64() {
            return (503, json!({ "error": "down" }));
        }
        let code = "user_key_epoch_stale";
        (
            409,
            json!({ "code": code, "error": "stale user key epoch" }),
        )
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

    fn handle_leave_request(
        &mut self,
        method: &str,
        url: &str,
        body: &Value,
    ) -> Option<(u16, Value)> {
        if method != "PUT" || !url.ends_with("/leave-request") {
            return None;
        }
        self.leave_requests.push(body.clone());
        Some((
            200,
            json!({
                "organizationId": body["organizationId"],
                "isPersonalOrganizationOwner": false, "syncPaused": true, "leaveRequestedAt": body["requestedAt"],
            }),
        ))
    }

    fn handle(&mut self, method: &str, url: &str, body: &Value) -> (u16, Value) {
        if method == "POST" && url.ends_with("/organizations") {
            return self.create_organization(body);
        }
        self.handle_auth_and_chain(method, url, body)
            .or_else(|| self.handle_pairing(method, url, body))
            .or_else(|| self.handle_leave_request(method, url, body))
            .unwrap_or_else(|| panic!("unexpected HTTP route: {method} {url}"))
    }
}

pub(crate) fn drive_workflow(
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
        status = answer_request(host, state, server, &status, req_id);
    }
    panic!("workflow exceeded 32 HTTP steps");
}

pub(crate) fn answer_request(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    status: &Value,
    req_id: u64,
) -> Value {
    let (code, resp_json) = serve_request(server, status, req_id);
    deliver_json(host, state, req_id, code, &resp_json)
}

/// Lets `server` act on a request, and returns the answer without delivering it.
pub(crate) fn serve_request(
    server: &mut MockAuthServer,
    status: &Value,
    req_id: u64,
) -> (u16, Value) {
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
    server.handle(method, url, &body)
}
