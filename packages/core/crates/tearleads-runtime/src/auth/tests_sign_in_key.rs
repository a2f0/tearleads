//! Which key an install signs in with, and when it does not sign in at all.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::RemoteAuthWorkflowOperation;

use crate::auth::tests_remote_auth_ops::{
    deliver_json, enroll_signing_device, first_http, setup_sync,
};
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::sync::tests_sync_credentials_device::run_sql;
use crate::test_host::{
    NativeCallbackHost, auth_op_req, open_identity_proto, proto_status_to_test_json,
    remote_auth_proto,
};

const ORIGIN: &str = "https://api.example";
const USER_ID: &str = "u-1";

#[derive(Debug, Clone, Copy)]
enum LoginOpt {
    RootKey,
    Account,
    AddDevice,
    SignInOnly,
    RootFingerprint,
    Challenge,
}

/// An install that is signed out.
struct Install {
    host: NativeCallbackHost,
    state: WasmEngineState,
    root_public: Vec<u8>,
    root_secret: Vec<u8>,
    device: Option<String>,
}

impl Install {
    /// `stored` is what it knows of its device: `enrolled`, `pending`, `removed` or nothing.
    fn new(stored: Option<&str>) -> Self {
        let (host, state) = setup_sync(false);
        let (root_public, root_secret) = ml_dsa87_keygen(&[0x31_u8; 32]).unwrap();
        let device = stored.map(|status| {
            let device = enroll_signing_device(&host, "dev-1");
            let set = format!(r#"UPDATE "user_device_enrollments" SET status = '{status}';"#);
            run_sql(&host, &set);
            device
        });
        Self {
            host,
            state,
            root_public,
            root_secret,
            device,
        }
    }

    /// Its database names the account of the root key.
    fn knowing_its_account(mut self) -> Self {
        let (kem, _) = ml_kem1024_keygen(&[0x32_u8; 64]).unwrap();
        crate::test_host::set_identity_account_binding_proto(
            &self.host,
            &mut self.state,
            ORIGIN,
            USER_ID,
            (&self.root_public, &kem),
            tearleads_proto::engine::v1::IdentityPinProvenance::Self_,
        );
        self
    }

    fn root(&self) -> String {
        hex_lower(&sha256_bytes(&self.root_public))
    }

    fn start(&mut self, parts: &[LoginOpt]) -> Value {
        let mut req = auth_op_req(RemoteAuthWorkflowOperation::Login);
        req.claim_token = Some("a-token-for-this-sign-in".to_owned());
        for opt in parts {
            match opt {
                LoginOpt::RootKey => {
                    let (rec_pub, rec_sec) = ml_kem1024_keygen(&[0x32_u8; 64]).unwrap();
                    let fp = open_identity_proto(
                        &self.host,
                        &mut self.state,
                        &self.root_public,
                        &self.root_secret,
                        &rec_pub,
                        &rec_sec,
                    )
                    .signing_fingerprint;
                    req.use_open_root_identity = true;
                    req.root_signing_key_fingerprint = Some(fp);
                }
                LoginOpt::Account => req.user_id = Some(USER_ID.to_owned()),
                LoginOpt::AddDevice => req.add_device = true,
                LoginOpt::SignInOnly => req.sign_in_only = true,
                LoginOpt::RootFingerprint => req.root_signing_key_fingerprint = Some(self.root()),
                LoginOpt::Challenge => req.challenge_hex = Some("aa".repeat(32)),
            }
        }
        let status = remote_auth_proto(&self.host, &mut self.state, &req);
        proto_status_to_test_json(&status)
    }

    /// The key that it signs in with.
    fn key(&mut self, parts: &[LoginOpt]) -> String {
        let (_, _, _, body) = first_http(&self.start(parts));
        body["fingerprint"].as_str().unwrap().to_owned()
    }

    /// The code that refuses the sign-in before the server hears of it.
    fn refusal(&mut self, parts: &[LoginOpt]) -> Value {
        let done = self.start(parts);
        assert_eq!(done["activeHttpRequestIds"], json!([]), "{done}");
        let result = &done["lastWorkflowResult"];
        assert_eq!(result["ok"], false, "{done}");
        result["errorCode"].clone()
    }

    /// Signs in, and the server refuses the key. Returns the result.
    fn refused_by_server(&mut self, parts: &[LoginOpt], status: u16, error: &str) -> Value {
        let (id, ..) = first_http(&self.start(parts));
        let answer = json!({ "error": error });
        let done = deliver_json(&self.host, &mut self.state, id, status, &answer);
        assert_eq!(done["lastWorkflowResult"]["ok"], false, "{done}");
        done["lastWorkflowResult"].clone()
    }

    fn status(&self) -> DeviceEnrollmentStatus {
        let mut storage = HostStoragePort::new(&self.host);
        let row = get_user_device_enrollment(&mut storage, ORIGIN, USER_ID);
        row.unwrap().unwrap().status
    }
}

/// The page offers the root key whenever it holds it, and a person may have asked to add this
/// install again. Neither makes a session that names no device.
#[test]
fn an_install_with_a_device_signs_in_as_that_device() {
    let known = || Install::new(Some("enrolled")).knowing_its_account();
    for parts in [
        vec![LoginOpt::RootKey],
        vec![LoginOpt::RootKey, LoginOpt::Account],
        vec![LoginOpt::RootKey, LoginOpt::AddDevice],
        vec![LoginOpt::Account],
        vec![LoginOpt::RootFingerprint],
        // An install that knows neither its account nor its root key has only its device.
        vec![],
    ] {
        let mut install = known();
        let device = install.device.clone().unwrap();
        assert_eq!(install.key(&parts), device, "{parts:?}");
    }
}

/// The device of the other account cannot be read, so it would refuse.
#[test]
fn the_fingerprint_of_the_root_key_picks_between_two_accounts() {
    let other = r#"INSERT INTO "user_device_enrollments" (
            identity_trust_domain, user_id, status, device_id, signing_public_key,
            signing_private_key, encapsulation_public_key, encapsulation_secret_key,
            key_epoch_secrets, chain_version, chain_state_hash, updated_at)
        SELECT identity_trust_domain, 'u-2', status, 'dev-2', signing_public_key,
            '!', encapsulation_public_key, encapsulation_secret_key,
            key_epoch_secrets, chain_version, chain_state_hash, '2026-05-01T00:00:00.000Z'
        FROM "user_device_enrollments";"#;
    let mut install = Install::new(Some("enrolled")).knowing_its_account();
    run_sql(&install.host, other);
    let device = install.device.clone().unwrap();
    assert_eq!(install.key(&[LoginOpt::RootFingerprint]), device);
}

#[test]
fn an_install_whose_device_was_removed_does_not_sign_in() {
    let mut install = Install::new(Some("removed")).knowing_its_account();
    for parts in [
        vec![LoginOpt::RootKey],
        vec![LoginOpt::RootKey, LoginOpt::Account],
        vec![LoginOpt::RootKey, LoginOpt::AddDevice],
        vec![LoginOpt::Account],
    ] {
        assert_eq!(install.refusal(&parts), "device_removed", "{parts:?}");
        assert_eq!(install.status(), DeviceEnrollmentStatus::Removed);
    }
}

/// Its device may have been removed too — even when both the database and
/// session were wiped — so the root key adds it only if a person asks, or if
/// the caller opens a session without enrolling (`signInOnly`).
#[test]
fn an_install_without_a_device_is_added_only_if_a_person_asked() {
    for (is_known, names_account) in [(false, false), (true, false), (true, true), (false, true)] {
        let mut install = Install::new(None);
        if is_known {
            install = install.knowing_its_account();
        }
        let mut offered = vec![LoginOpt::RootKey];
        offered.extend(names_account.then_some(LoginOpt::Account));
        assert_eq!(install.refusal(&offered), "device_unknown", "{offered:?}");

        let mut with_add = offered.clone();
        with_add.push(LoginOpt::AddDevice);
        assert_eq!(install.key(&with_add), install.root(), "{with_add:?}");

        let mut sign_in_only_install = Install::new(None);
        if is_known {
            sign_in_only_install = sign_in_only_install.knowing_its_account();
        }
        let mut with_only = offered;
        with_only.push(LoginOpt::SignInOnly);
        assert_eq!(
            sign_in_only_install.key(&with_only),
            sign_in_only_install.root(),
            "{with_only:?}"
        );
    }
}

/// It takes a session to learn what became of the enrollment.
#[test]
fn the_root_key_finishes_an_enrollment_without_an_answer() {
    let mut install = Install::new(Some("pending")).knowing_its_account();
    assert_eq!(install.refusal(&[LoginOpt::Account]), "enrollment_required");
    assert_eq!(install.key(&[LoginOpt::RootKey]), install.root());
}

/// A caller-supplied challenge (registration or explicit root-key recovery) uses the root key.
#[test]
fn the_challenge_of_a_registration_is_for_the_root_key() {
    let mut install = Install::new(Some("enrolled")).knowing_its_account();
    let refusal = install.refusal(&[LoginOpt::Account, LoginOpt::Challenge]);
    assert_eq!(refusal, "enrollment_required");
    assert_eq!(
        install.key(&[LoginOpt::RootKey, LoginOpt::Challenge]),
        install.root()
    );

    let mut removed = Install::new(Some("removed")).knowing_its_account();
    assert_eq!(
        removed.key(&[LoginOpt::RootKey, LoginOpt::Challenge]),
        removed.root()
    );
}

#[test]
fn a_device_that_cannot_be_read_does_not_sign_in() {
    let damage = r#"UPDATE "user_device_enrollments" SET signing_private_key = '!';"#;
    let mut install = Install::new(Some("enrolled")).knowing_its_account();
    run_sql(&install.host, damage);
    assert_eq!(
        install.refusal(&[LoginOpt::RootKey, LoginOpt::AddDevice]),
        "device_unreadable"
    );
}

/// The answer is not signed, so the device stays what it was: only the list of the user's
/// devices says that it was removed.
#[test]
fn a_device_key_that_the_server_does_not_know_is_named() {
    let unknown = "Unknown fingerprint";
    for (status, error, code) in [
        (404, unknown, json!("device_unregistered")),
        // From a proxy, another route, and an API that is not ready.
        (404, "HTTP 404", Value::Null),
        (404, "User not found", Value::Null),
        (503, unknown, Value::Null),
    ] {
        let mut install = Install::new(Some("enrolled"));
        let refused = install.refused_by_server(&[LoginOpt::Account], status, error);
        assert_eq!(refused["errorCode"], code, "{status} {error}: {refused}");
        assert_eq!(install.status(), DeviceEnrollmentStatus::Enrolled);
    }
    let mut install = Install::new(None);
    let refused =
        install.refused_by_server(&[LoginOpt::RootKey, LoginOpt::AddDevice], 404, unknown);
    assert_eq!(refused["errorCode"], Value::Null, "{refused}");
    assert_eq!(refused["status"], 404, "{refused}");
}
