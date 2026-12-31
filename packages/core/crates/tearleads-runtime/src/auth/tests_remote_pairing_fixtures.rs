//! Auth server double and root enrollment shared by device tests.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{KeyingRefusal, read_artifact};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::auth::device_enrollment::{
    RootKeyMaterial, author_genesis_device_state, persist_genesis_device_enrollment,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::{artifact_from_json, hex_lower};
use zeroize::Zeroizing;

use crate::auth::tests_remote_auth_ops::deliver_json;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

/// The personal organization of the test user: its id is derived from `ctr-root`.
pub(crate) const PERSONAL_ORG: &str = "3d9cfbe5-3124-4ac6-b8e3-1fb383acd7c8";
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

    pub(crate) fn to_material(&self) -> RootKeyMaterial {
        RootKeyMaterial {
            signing_public_key: decode_canonical_base64(&self.verify).unwrap(),
            signing_secret_key: Zeroizing::new(decode_canonical_base64(&self.sign).unwrap()),
            recovery_public_key: decode_canonical_base64(&self.encap).unwrap(),
            recovery_secret_key: Zeroizing::new(decode_canonical_base64(&self.decap).unwrap()),
        }
    }

    pub(crate) fn pub_bytes(&self) -> (Vec<u8>, Vec<u8>) {
        (
            decode_canonical_base64(&self.verify).unwrap(),
            decode_canonical_base64(&self.encap).unwrap(),
        )
    }

    pub(crate) fn open_identity(
        &self,
        host: &NativeCallbackHost,
        state: &mut WasmEngineState,
    ) -> String {
        let m = self.to_material();
        crate::test_host::open_identity_proto(
            host,
            state,
            &m.signing_public_key,
            &m.signing_secret_key,
            &m.recovery_public_key,
            &m.recovery_secret_key,
        )
        .signing_fingerprint
    }

    pub(crate) fn remove_device_req(
        &self,
        target_device_id: &str,
        organization_id: Option<&str>,
        actor: tearleads_proto::engine::v1::RemoteDeviceActor,
    ) -> tearleads_proto::engine::v1::RemoteAuthWorkflowRequest {
        let (v, e) = self.pub_bytes();
        let mut req = crate::test_host::auth_device_req(
            tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::RemoveDevice,
            TEST_USER_ID,
            (&v, &e),
        );
        req.target_device_id = Some(target_device_id.to_owned());
        req.organization_id = organization_id.map(str::to_owned);
        req.actor = Some(actor);
        req
    }

    pub(crate) fn list_devices_req(
        &self,
        open_fp: Option<&str>,
    ) -> tearleads_proto::engine::v1::RemoteAuthWorkflowRequest {
        let (v, e) = self.pub_bytes();
        let mut req = crate::test_host::auth_device_req(
            tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::ListDevices,
            TEST_USER_ID,
            (&v, &e),
        );
        if let Some(fp) = open_fp {
            req.use_open_root_identity = true;
            req.root_signing_key_fingerprint = Some(fp.to_owned());
        }
        req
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
    let root_keys = keys.to_material();
    let mut rng = HostRng::new(host);
    let genesis = author_genesis_device_state(
        &PureRustBulkCrypto,
        &mut rng,
        TEST_USER_ID,
        &root_keys,
        Some("Founder Root"),
        None,
        now_iso,
    )
    .unwrap();
    let (status, _) = server
        .handle_auth_and_chain("PUT", "/auth/device-state", &genesis.bundle.bundle_json)
        .unwrap();
    assert_eq!(status, 200);
    let mut storage = HostStoragePort::new(host);
    let _ = persist_genesis_device_enrollment(
        &mut storage,
        origin,
        TEST_USER_ID,
        &root_keys,
        &genesis,
        now_iso,
    )
    .unwrap();
}

/// An install that no device was enrolled on yet. Each makes device keys of its own.
pub(crate) fn new_install(
    server: &mut MockAuthServer,
    authenticated: bool,
) -> (NativeCallbackHost, WasmEngineState) {
    let (host, state) = setup_host(TEST_USER_ID, authenticated);
    host.start_rng_at(1 + server.installs * 1_000_000);
    server.installs += 1;
    (host, state)
}

/// An install that has signed in with the root key, and has no device yet.
pub(crate) fn signed_in_install(
    server: &mut MockAuthServer,
    keys: &RootKeys,
) -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = new_install(server, true);
    let material = keys.to_material();
    crate::test_host::set_identity_account_binding_proto(
        &host,
        &mut state,
        "https://api.tearleads.test",
        TEST_USER_ID,
        (&material.signing_public_key, &material.recovery_public_key),
        tearleads_proto::engine::v1::IdentityPinProvenance::Self_,
    );
    (host, state)
}

/// Enrolls the root device of [`TEST_USER_ID`] with `server`.
pub(crate) fn enroll_root(
    server: &mut MockAuthServer,
    keys: &RootKeys,
) -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = signed_in_install(server, keys);
    if server.links.is_empty() {
        register_genesis_device(&host, server, keys);
    } else {
        enroll_device(&host, &mut state, server, keys);
    }
    (host, state)
}

/// Starts the internal `EnrollDevice` auth workflow directly via `start_auth_spec_raw`
/// (mirroring RPC lifecycle hooks `begin_command` and `finalize_sync_workflow_slices`,
/// since `EnrollDevice` is intentionally omitted from the public Protobuf enum).
pub(crate) fn start_enroll_device_proto<H: crate::host_bridge::EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    keys: &RootKeys,
    label: &str,
) -> tearleads_proto::engine::v1::SyncStatus {
    state.begin_command();
    let spec = crate::auth::commands_remote_auth_parse::AuthWorkflowSpec::EnrollDevice(Box::new(
        crate::auth::commands_remote_auth_parse::EnrollDeviceSpec {
            user_id: TEST_USER_ID.to_owned(),
            root_keys: keys.to_material(),
            label: Some(label.to_owned()),
            descriptor: None,
            from_retry: false,
        },
    ));
    let (effects, wf) =
        crate::remote::commands_remote::start_auth_spec_raw(host, state, spec, None, None).unwrap();
    let mut ctx = crate::proto_dispatch::EngineDispatchCtx { host, state };
    crate::sync::proto_sync_helpers::finalize_sync_workflow_slices(&mut ctx, &effects, false);
    crate::sync::proto_sync_status::encode_sync_status_proto(
        state.sync.as_ref().unwrap(),
        &effects,
        wf.as_ref(),
    )
}

/// Enrolls the install with the root keys, as its first device or a new one.
pub(crate) fn enroll_device(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    keys: &RootKeys,
) {
    let started = start_enroll_device_proto(host, state, keys, "Founder Root");
    let enrolled = drive_workflow_proto(host, state, server, started);
    assert!(
        crate::test_host::last_remote_workflow_result(&enrolled).ok,
        "{enrolled:?}"
    );
}

pub(crate) fn setup_host(
    user_id: &str,
    authenticated: bool,
) -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    crate::test_host::migrate_schema_proto(&host, &mut state);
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
    let _ = crate::test_host::sync_init_origin_proto(
        host,
        state,
        "https://api.tearleads.test",
        None,
        user_id,
        device_id,
    );
    if authenticated {
        let _ = crate::test_host::sync_set_session_proto(
            host,
            state,
            user_id,
            "tok-initial",
            1_775_044_800_000_u64,
            Some("ws-init"),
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
    /// The policy of the one organization that it has, if any.
    pub(crate) organization_policy: Option<Value>,
    /// Bodies of the leave requests that were filed.
    pub(crate) leave_requests: Vec<Value>,
    key_envelopes: Value,
    sealed_keyring: Value,
    /// How many pairings were started.
    pub(crate) pairing_seq: u32,
    pairing_id: String,
    status_token: String,
    pending_pairing: Option<Value>,
    completed_pairing: Option<Value>,
    tok_seq: u32,
    /// Bodies of `POST /organizations`.
    pub(crate) created_organizations: Vec<Value>,
    /// Sent in place of a device's key epochs.
    pub(crate) key_answer: Option<(u16, Value)>,
    /// Sent in place of a challenge.
    pub(crate) challenge_answer: Option<(u16, Value)>,
    /// How many challenges were asked for, and how many sessions were ended.
    pub(crate) challenges: u32,
    pub(crate) logouts: u32,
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
            self.challenges += 1;
            let known = (200, json!({ "challenge": "a".repeat(64) }));
            return Some(self.challenge_answer.clone().unwrap_or(known));
        }
        if method == "POST" && url.ends_with("/auth/verify") {
            self.tok_seq += 1;
            return Some((
                200,
                json!({
                    "authenticated": true, "userId": self.user_id,
                    "token": format!("secret-tok-{}", self.tok_seq),
                    "wsTicket": format!("secret-ws-{}", self.tok_seq),
                    "organizationId": PERSONAL_ORG, "rootContainerId": "ctr-root", "isRoot": false,
                    "userDeviceHead": self.head
                }),
            ));
        }
        if method == "POST" && url.ends_with("/auth/logout") {
            self.logouts += 1;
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
        if method == "GET" && url.contains("/principals/organization/") {
            return self.organization_policy.clone().map(|policy| (200, policy));
        }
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

    pub(crate) fn handle(&mut self, method: &str, url: &str, body: &Value) -> (u16, Value) {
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

pub(crate) fn drive_workflow_proto(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    mut status: tearleads_proto::engine::v1::SyncStatus,
) -> tearleads_proto::engine::v1::SyncStatus {
    let mut captured_wf = None;
    for _ in 0..32 {
        if captured_wf.is_none() && status.last_workflow_result.is_some() {
            captured_wf = status.last_workflow_result.clone();
        }
        let Some((req_id, method, url, body)) = crate::test_host::find_proto_http(&status) else {
            assert_eq!(
                status.pending_http_request_id, None,
                "workflow stalled with pending_http_request_id and no SendHttp effect: {status:?}"
            );
            if let Some(wf) = captured_wf {
                status.last_workflow_result = Some(wf);
            }
            return status;
        };
        let (code, resp_json) = server.handle(&method, &url, &body);
        status = crate::test_host::deliver_http_json_proto(
            host,
            state,
            req_id,
            u32::from(code),
            &resp_json,
        );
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
