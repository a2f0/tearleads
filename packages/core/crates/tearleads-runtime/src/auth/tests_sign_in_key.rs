//! Which key an install signs in with, and when it does not sign in at all.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;

use crate::auth::tests_remote_auth_ops::{
    call_ok, deliver_json, enroll_signing_device, first_http, setup_sync,
};
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::sync::tests_sync_credentials_device::run_sql;
use crate::test_host::NativeCallbackHost;

const ORIGIN: &str = "https://api.example";
const USER_ID: &str = "u-1";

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
        let binding = json!({
            "identityTrustDomain": ORIGIN,
            "userId": USER_ID,
            "signingPublicKeyBase64": encode_canonical_base64(&self.root_public),
            "encapsulationPublicKeyBase64": encode_canonical_base64(&kem),
        });
        let set = "setIdentityAccountBinding";
        let _ = call_ok(&self.host, &mut self.state, set, &binding);
        self
    }

    fn root(&self) -> String {
        hex_lower(&sha256_bytes(&self.root_public))
    }

    /// What the page sends if it holds the root key.
    fn root_key(&self) -> Value {
        let (recovery_public, recovery_secret) = ml_kem1024_keygen(&[0x32_u8; 64]).unwrap();
        json!({
            "signingPublicKeyBase64": encode_canonical_base64(&self.root_public),
            "signingSecretKeyBase64": encode_canonical_base64(&self.root_secret),
            "recoveryPublicKeyBase64": encode_canonical_base64(&recovery_public),
            "recoverySecretKeyBase64": encode_canonical_base64(&recovery_secret),
        })
    }

    fn start(&mut self, parts: &[&Value]) -> Value {
        let mut asked = json!({ "operation": "login", "claimToken": "a-token-for-this-sign-in" });
        for part in parts {
            asked
                .as_object_mut()
                .unwrap()
                .extend(part.as_object().unwrap().clone());
        }
        call_ok(&self.host, &mut self.state, "remoteAuthWorkflow", &asked)
    }

    /// The key that it signs in with.
    fn key(&mut self, parts: &[&Value]) -> String {
        let (_, _, _, body) = first_http(&self.start(parts));
        body["fingerprint"].as_str().unwrap().to_owned()
    }

    /// The code that refuses the sign-in before the server hears of it.
    fn refusal(&mut self, parts: &[&Value]) -> Value {
        let done = self.start(parts);
        assert_eq!(done["activeHttpRequestIds"], json!([]), "{done}");
        let result = &done["lastWorkflowResult"];
        assert_eq!(result["ok"], false, "{done}");
        result["errorCode"].clone()
    }

    /// Signs in, and the server refuses the key. Returns the result.
    fn refused_by_server(&mut self, parts: &[&Value], status: u16, error: &str) -> Value {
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

fn account() -> Value {
    json!({ "userId": USER_ID })
}

fn add_device() -> Value {
    json!({ "addDevice": true })
}

/// The page offers the root key whenever it holds it, and a person may have asked to add this
/// install again. Neither makes a session that names no device.
#[test]
fn an_install_with_a_device_signs_in_as_that_device() {
    let known = || Install::new(Some("enrolled")).knowing_its_account();
    let (root_key, root) = (known().root_key(), known().root());
    let fingerprint = json!({ "rootSigningKeyFingerprint": root });
    for parts in [
        vec![&root_key],
        vec![&root_key, &account()],
        vec![&root_key, &add_device()],
        vec![&account()],
        vec![&fingerprint],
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
    let fingerprint = json!({ "rootSigningKeyFingerprint": install.root() });
    assert_eq!(install.key(&[&fingerprint]), device);
}

#[test]
fn an_install_whose_device_was_removed_does_not_sign_in() {
    let mut install = Install::new(Some("removed")).knowing_its_account();
    let root_key = install.root_key();
    for parts in [
        vec![&root_key],
        vec![&root_key, &account()],
        vec![&root_key, &add_device()],
        vec![&account()],
    ] {
        assert_eq!(install.refusal(&parts), "device_removed", "{parts:?}");
        assert_eq!(install.status(), DeviceEnrollmentStatus::Removed);
    }
}

fn sign_in_only() -> Value {
    json!({ "signInOnly": true })
}

/// Its device may have been removed too — even when both the database and
/// session were wiped — so the root key adds it only if a person asks, or if
/// the caller opens a session without enrolling (`signInOnly`).
#[test]
fn an_install_without_a_device_is_added_only_if_a_person_asked() {
    let (named, add, only) = (account(), add_device(), sign_in_only());
    for (is_known, names_account) in [(false, false), (true, false), (true, true), (false, true)] {
        let mut install = Install::new(None);
        if is_known {
            install = install.knowing_its_account();
        }
        let root_key = install.root_key();
        let mut offered = vec![&root_key];
        offered.extend(names_account.then_some(&named));
        assert_eq!(install.refusal(&offered), "device_unknown", "{offered:?}");

        let mut with_add = offered.clone();
        with_add.push(&add);
        assert_eq!(install.key(&with_add), install.root(), "{with_add:?}");

        let mut sign_in_only_install = Install::new(None);
        if is_known {
            sign_in_only_install = sign_in_only_install.knowing_its_account();
        }
        let root_key = sign_in_only_install.root_key();
        let mut with_only = vec![&root_key];
        with_only.extend(names_account.then_some(&named));
        with_only.push(&only);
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
    let root_key = install.root_key();
    assert_eq!(install.refusal(&[&account()]), "enrollment_required");
    assert_eq!(install.key(&[&root_key]), install.root());
}

/// A caller-supplied challenge (registration or explicit root-key recovery) uses the root key.
#[test]
fn the_challenge_of_a_registration_is_for_the_root_key() {
    let challenge = json!({ "challengeHex": "aa".repeat(32) });
    let mut install = Install::new(Some("enrolled")).knowing_its_account();
    let refusal = install.refusal(&[&account(), &challenge]);
    assert_eq!(refusal, "enrollment_required");
    let root_key = install.root_key();
    assert_eq!(install.key(&[&root_key, &challenge]), install.root());

    let mut removed = Install::new(Some("removed")).knowing_its_account();
    let removed_root = removed.root_key();
    assert_eq!(removed.key(&[&removed_root, &challenge]), removed.root());
}

#[test]
fn a_device_that_cannot_be_read_does_not_sign_in() {
    let damage = r#"UPDATE "user_device_enrollments" SET signing_private_key = '!';"#;
    let mut install = Install::new(Some("enrolled")).knowing_its_account();
    run_sql(&install.host, damage);
    let root_key = install.root_key();
    assert_eq!(
        install.refusal(&[&root_key, &add_device()]),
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
        let refused = install.refused_by_server(&[&account()], status, error);
        assert_eq!(refused["errorCode"], code, "{status} {error}: {refused}");
        assert_eq!(install.status(), DeviceEnrollmentStatus::Enrolled);
    }
    let mut install = Install::new(None);
    let root_key = install.root_key();
    let add = add_device();
    let refused = install.refused_by_server(&[&root_key, &add], 404, unknown);
    assert_eq!(refused["errorCode"], Value::Null, "{refused}");
    assert_eq!(refused["status"], 404, "{refused}");
}
