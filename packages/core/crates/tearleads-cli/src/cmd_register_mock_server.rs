use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_verify;
use tearleads_engine::auth::register::LEGAL_TERMS_OUTDATED_ERROR_CODE;
use tearleads_engine::sync::crypto::auth_challenge_signing_bytes;
use tearleads_engine::sync::hex_lower;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::error::HostError;
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::{KeychainBackend, MemoryKeychain};
use zeroize::Zeroizing;

use crate::args::parse_cli_args;
use crate::error::CliError;
use crate::io_ctx::{CliEnv, HttpPortFactory};
use crate::test_support::argv;

pub(crate) fn lock_state(
    state: &Arc<Mutex<MockRegisterState>>,
) -> Result<MutexGuard<'_, MockRegisterState>, CliError> {
    state
        .lock()
        .map_err(|_| CliError::Runtime("mock lock poisoned".to_owned()))
}

pub(crate) fn req_field<'a>(obj: &'a Value, field: &str) -> Result<&'a str, CliError> {
    obj.get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| CliError::Runtime(format!("missing {field}")))
}

pub(crate) fn assert_usage_err(args: &[&str], needle: &str) {
    let err = parse_cli_args(&argv(args)).err();
    assert!(
        matches!(err, Some(CliError::Usage(_))),
        "expected Usage error for {args:?}, got {err:?}"
    );
    if let Some(e) = err {
        assert_eq!(e.exit_code(), 2);
        assert!(
            e.to_string().contains(needle),
            "expected error containing {needle:?}, got: {e}"
        );
    }
}

#[derive(Clone)]
pub(crate) struct RegisteredAccountRecord {
    pub(crate) user_id: String,
    pub(crate) organization_id: String,
    pub(crate) root_container_id: String,
    pub(crate) signing_public_key: Vec<u8>,
}

pub(crate) enum RegisterServerMode {
    Accept,
    LegalTermsOutdated(String),
    DuplicateSigningKey(String),
}

pub(crate) enum ProbeFault {
    None,
    ServerError,
    TwoFactorRequired,
}

pub(crate) struct MockRegisterState {
    pub(crate) expected_origin: String,
    pub(crate) accounts: BTreeMap<String, RegisteredAccountRecord>,
    pub(crate) challenge_hex: String,
    pub(crate) challenge_calls: usize,
    pub(crate) register_calls: usize,
    pub(crate) logout_calls: usize,
    pub(crate) captured_register_body: Option<Value>,
    pub(crate) register_mode: RegisterServerMode,
    pub(crate) probe_fault: ProbeFault,
}

impl MockRegisterState {
    pub(crate) fn new(expected_origin: &str) -> Self {
        Self {
            expected_origin: expected_origin.to_owned(),
            accounts: BTreeMap::new(),
            challenge_hex: "c".repeat(64),
            challenge_calls: 0,
            register_calls: 0,
            logout_calls: 0,
            captured_register_body: None,
            register_mode: RegisterServerMode::Accept,
            probe_fault: ProbeFault::None,
        }
    }
}

#[derive(Clone)]
pub(crate) struct MockRegisterHttpFactory {
    pub(crate) state: Arc<Mutex<MockRegisterState>>,
}

pub(crate) struct MockRegisterHttpPort {
    api_origin: String,
    state: Arc<Mutex<MockRegisterState>>,
}

impl HttpPortFactory for MockRegisterHttpFactory {
    type Port = MockRegisterHttpPort;

    fn create(&self, api_origin: &str) -> Result<Self::Port, CliError> {
        let guard = self
            .state
            .lock()
            .map_err(|_| CliError::Runtime("mock lock poisoned".to_owned()))?;
        assert_eq!(api_origin, guard.expected_origin);
        drop(guard);
        Ok(MockRegisterHttpPort {
            api_origin: api_origin.to_owned(),
            state: Arc::clone(&self.state),
        })
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct UnavailableKeychain;

impl KeychainBackend for UnavailableKeychain {
    fn label(&self) -> &'static str {
        "the credential store"
    }

    fn get(&self, _service: &str, _account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, HostError> {
        Err(HostError::Keychain {
            kind: "unavailable",
            message: "OS credential storage is unavailable.".to_owned(),
        })
    }

    fn set(&self, _service: &str, _account: &str, _secret: &[u8]) -> Result<(), HostError> {
        Err(HostError::Keychain {
            kind: "unavailable",
            message: "OS credential storage is unavailable.".to_owned(),
        })
    }

    fn delete(&self, _service: &str, _account: &str) -> Result<bool, HostError> {
        Err(HostError::Keychain {
            kind: "unavailable",
            message: "OS credential storage is unavailable.".to_owned(),
        })
    }
}

pub(crate) fn make_register_env(
    expected_origin: &str,
    data_dir: Option<PathBuf>,
) -> (
    CliEnv<MemoryKeychain, MockRegisterHttpFactory>,
    Arc<Mutex<MockRegisterState>>,
) {
    let state = Arc::new(Mutex::new(MockRegisterState::new(expected_origin)));
    let env = CliEnv {
        key_store: RecoveryKeyStore::new(MemoryKeychain::default()),
        http_factory: MockRegisterHttpFactory {
            state: Arc::clone(&state),
        },
        data_dir,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };
    (env, state)
}

pub(crate) fn make_unavailable_keychain_env(
    state: Arc<Mutex<MockRegisterState>>,
) -> CliEnv<UnavailableKeychain, MockRegisterHttpFactory> {
    CliEnv {
        key_store: RecoveryKeyStore::new(UnavailableKeychain),
        http_factory: MockRegisterHttpFactory { state },
        data_dir: None,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    }
}

fn json_http_response(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: body.to_string().into_bytes(),
    }
}

impl HttpPort for MockRegisterHttpPort {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let path = request
            .url
            .strip_prefix(&self.api_origin)
            .ok_or_else(|| PortError::Io(format!("unexpected origin: {}", request.url)))?;
        let body: Value = if request.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&request.body)
                .map_err(|e| PortError::Io(format!("invalid request JSON: {e}")))?
        };
        let mut st = self
            .state
            .lock()
            .map_err(|_| PortError::Io("mock lock poisoned".to_owned()))?;

        match (request.method, path) {
            (HttpMethod::Post, "/auth/challenge") => Ok(handle_challenge(&mut st, &body)),
            (HttpMethod::Post, "/auth/verify") => Ok(handle_verify(&st, &body)),
            (HttpMethod::Post, "/auth/logout") => Ok(handle_logout(&mut st, request)),
            (HttpMethod::Post, "/auth/register") => Ok(handle_register(&mut st, &body)),
            _ => Ok(json_http_response(404, &json!({ "error": "not found" }))),
        }
    }
}

fn handle_challenge(st: &mut MockRegisterState, body: &Value) -> HttpResponse {
    st.challenge_calls += 1;
    if matches!(st.probe_fault, ProbeFault::ServerError) {
        return json_http_response(503, &json!({ "error": "backend unavailable" }));
    }
    let fp = body
        .get("fingerprint")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if st.accounts.contains_key(fp) || matches!(st.probe_fault, ProbeFault::TwoFactorRequired) {
        json_http_response(200, &json!({ "challenge": st.challenge_hex }))
    } else {
        json_http_response(404, &json!({ "error": "Unknown fingerprint" }))
    }
}

fn handle_verify(st: &MockRegisterState, body: &Value) -> HttpResponse {
    if matches!(st.probe_fault, ProbeFault::TwoFactorRequired) {
        return json_http_response(
            401,
            &json!({
                "authenticated": false,
                "code": "two_factor_required",
                "error": "Two-factor code required"
            }),
        );
    }
    let fp = body
        .get("fingerprint")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let sig_b64 = body
        .get("signature")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Some(acct) = st.accounts.get(fp) else {
        return json_http_response(
            404,
            &json!({ "authenticated": false, "error": "Unknown fingerprint" }),
        );
    };
    let valid = decode_canonical_base64(sig_b64).is_some_and(|sig| {
        auth_challenge_signing_bytes(&st.expected_origin, &st.challenge_hex, fp)
            .is_ok_and(|msg| ml_dsa87_verify(&sig, &msg, &acct.signing_public_key, &[]))
    });
    if valid {
        json_http_response(
            200,
            &json!({
                "authenticated": true,
                "token": format!("tok-{}", acct.user_id),
                "userId": acct.user_id,
                "organizationId": acct.organization_id,
                "rootContainerId": acct.root_container_id,
                "isRoot": false
            }),
        )
    } else {
        json_http_response(
            401,
            &json!({ "authenticated": false, "error": "Invalid signature" }),
        )
    }
}

fn handle_logout(st: &mut MockRegisterState, request: &HttpRequest) -> HttpResponse {
    let has_bearer = request.headers.iter().any(|h| {
        h.name.eq_ignore_ascii_case("authorization") && h.value.starts_with("Bearer tok-")
    });
    if has_bearer {
        st.logout_calls += 1;
        json_http_response(200, &json!({ "ok": true }))
    } else {
        json_http_response(401, &json!({ "error": "missing token" }))
    }
}

fn handle_register(st: &mut MockRegisterState, body: &Value) -> HttpResponse {
    st.register_calls += 1;
    st.captured_register_body = Some(body.clone());
    match &st.register_mode {
        RegisterServerMode::LegalTermsOutdated(msg) => {
            return json_http_response(
                409,
                &json!({
                    "code": LEGAL_TERMS_OUTDATED_ERROR_CODE,
                    "error": msg,
                }),
            );
        }
        RegisterServerMode::DuplicateSigningKey(msg) => {
            return json_http_response(409, &json!({ "error": msg }));
        }
        RegisterServerMode::Accept => {}
    }

    let Some(user_id) = body.get("userId").and_then(Value::as_str) else {
        return json_http_response(400, &json!({ "error": "missing userId" }));
    };
    let Some(org_id) = body.get("organizationId").and_then(Value::as_str) else {
        return json_http_response(400, &json!({ "error": "missing organizationId" }));
    };
    let Some(root_id) = body.get("rootContainerId").and_then(Value::as_str) else {
        return json_http_response(400, &json!({ "error": "missing rootContainerId" }));
    };
    let Some(pk_b64) = body.get("signingPublicKey").and_then(Value::as_str) else {
        return json_http_response(400, &json!({ "error": "missing signingPublicKey" }));
    };
    let Some(signing_pk) = decode_canonical_base64(pk_b64) else {
        return json_http_response(400, &json!({ "error": "invalid signingPublicKey" }));
    };
    let fp = hex_lower(&sha256_bytes(&signing_pk));
    if st.accounts.contains_key(&fp) {
        return json_http_response(409, &json!({ "error": "Signing key already registered" }));
    }

    let org_meta_cid = body
        .pointer("/initialOrganizationMetadataContainer/container/event/objectId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let root_meta_upd = body
        .pointer("/initialRootMetadataDocument/initialSync/outgoingUpdates/0/id")
        .cloned()
        .unwrap_or(Value::Null);
    let org_meta_upd = body
        .pointer("/initialOrganizationMetadataContainer/initialMetadataSync/outgoingUpdates/0/id")
        .cloned()
        .unwrap_or(Value::Null);
    let org_profile_upd = body
        .pointer("/initialOrganizationProfileDocument/initialSync/outgoingUpdates/0/id")
        .cloned()
        .unwrap_or(Value::Null);
    let roster_profile_upd = body
        .pointer("/initialRosterProfileDocument/initialSync/outgoingUpdates/0/id")
        .cloned()
        .unwrap_or(Value::Null);

    st.accounts.insert(
        fp,
        RegisteredAccountRecord {
            user_id: user_id.to_owned(),
            organization_id: org_id.to_owned(),
            root_container_id: root_id.to_owned(),
            signing_public_key: signing_pk,
        },
    );

    json_http_response(
        201,
        &json!({
            "userId": user_id,
            "organizationId": org_id,
            "rootContainerId": root_id,
            "rootBundleDigest": "ab".repeat(32),
            "rootMetadataDocumentId": root_id,
            "organizationMetadataContainerId": org_meta_cid,
            "committedCoreMetadataUpdateIds": [root_meta_upd, org_meta_upd],
            "committedProfileUpdateIds": [org_profile_upd, roster_profile_upd],
            "commitLsn": "0/16B3748",
            "commitLsnMode": "tracked",
            "challenge": st.challenge_hex,
        }),
    )
}
