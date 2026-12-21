//! Shared test helper that seeds a registered user's genesis device chain (v1),
//! matching production `POST /auth/register`, plus security tests proving that
//! enrollment and seed-phrase recovery refuse an empty device chain.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{
    HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError, RngPort, StoragePort,
};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment, save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint, get_trusted_user_identity_pin,
    get_user_device_chain_checkpoint,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::{derive_identity_key_pairs, read_seed_phrase};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{KeyingRefusal, read_artifact};
use zeroize::Zeroizing;

use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, RootKeyMaterial, build_enrollment_row, enroll_user_device,
    self_pin_root_identity,
};
use crate::auth::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, AuthoredDeviceStateBundle, DeviceStateSigner,
    GeneratedDeviceKeys, UserDeviceDescriptor, author_user_device_state, generate_user_device_keys,
};
use crate::auth::device_recovery::{SeedPhraseRecoveryOptions, recover_with_seed_phrase};
use crate::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::{SyncError, artifact_from_json, hex_lower};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

impl StatefulDeviceChainHttp {
    /// Seeds a real genesis (v1) device state directly into this mock server,
    /// mirroring `POST /auth/register` without incrementing `put_count`.
    pub(crate) fn seed_genesis<R: RngPort>(
        &mut self,
        user_id: &str,
        root: &RootKeyMaterial,
        rng: &mut R,
        label: Option<&str>,
        descriptor: Option<&UserDeviceDescriptor>,
        now_iso: &str,
    ) -> (
        GeneratedDeviceKeys,
        Zeroizing<[u8; 32]>,
        AuthoredDeviceStateBundle,
    ) {
        let device_keys = generate_user_device_keys(rng).unwrap();
        let mut epoch1_secret = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *epoch1_secret).unwrap();
        let add_spec = AuthoredDeviceSpec {
            device_id: &device_keys.device_id,
            signing_public_key: &device_keys.signing_public_key,
            encapsulation_public_key: &device_keys.encapsulation_public_key,
            label,
            descriptor,
        };
        let empty_labels = tearleads_core::canonical::StringMap::new();
        let authored = author_user_device_state(
            &PureRustBulkCrypto,
            rng,
            &AuthorDeviceStateInput {
                user_id,
                root_signing_public_key: &root.signing_public_key,
                root_recovery_public_key: &root.recovery_public_key,
                previous: None,
                add_devices: &[add_spec],
                remove_device_ids: &[],
                update_device_labels: &empty_labels,
                update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
                key_epoch_secrets: &[*epoch1_secret],
                signer: DeviceStateSigner::Root {
                    signing_secret_key: &root.signing_secret_key,
                },
                signed_at: now_iso,
            },
        )
        .unwrap();
        let link = authored.bundle_json["link"].clone();
        let state_val = &link["state"];
        let art = artifact_from_json(state_val).unwrap();
        let state_hash = read_artifact(Some(&art), "state", |v| {
            let (st, _) = UserDeviceState::normalize_signed(v)?;
            Ok::<_, KeyingRefusal>(hex_lower(&st.hash()?))
        })
        .unwrap()
        .unwrap();
        let head = json!({
            "userId": state_val["userId"],
            "version": state_val["version"],
            "stateHash": state_hash,
        });
        self.links.push(link);
        self.head = Some(head);
        self.key_envelopes = authored.bundle_json["keyEnvelopes"].clone();
        self.sealed_keyring = authored.bundle_json["sealedUserKeyring"].clone();
        (device_keys, epoch1_secret, authored)
    }

    pub(crate) fn keys_response_json(&self) -> serde_json::Value {
        json!({
            "head": self.head,
            "keyEnvelopes": self.key_envelopes,
            "sealedUserKeyring": self.sealed_keyring,
        })
    }

    /// Seeds genesis (v1) on this mock server AND persists the founding device's
    /// self-pin, checkpoint, and `Enrolled` row in `db`, matching registration.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn seed_genesis_for_db<S: StoragePort + ?Sized, R: RngPort>(
        &mut self,
        db: &mut S,
        origin: &str,
        user_id: &str,
        root: &RootKeyMaterial,
        rng: &mut R,
        label: Option<&str>,
        descriptor: Option<&UserDeviceDescriptor>,
        now_iso: &str,
    ) -> DeviceEnrollmentOutcome {
        let (device_keys, epoch1_secret, authored) =
            self.seed_genesis(user_id, root, rng, label, descriptor, now_iso);
        let _ = self_pin_root_identity(
            db,
            origin,
            user_id,
            &root.signing_public_key,
            &root.recovery_public_key,
            now_iso,
        )
        .unwrap();
        let checkpoint = UserDeviceChainCheckpoint {
            identity_trust_domain: origin.to_owned(),
            user_id: user_id.to_owned(),
            root_signing_key_fingerprint: authored.head_state.root_signing_key_fingerprint.clone(),
            root_recovery_key_fingerprint: authored
                .head_state
                .root_recovery_key_fingerprint
                .clone(),
            version: i64::from(authored.version),
            state_hash: authored.state_hash.clone(),
            updated_at: now_iso.to_owned(),
        };
        let _ = advance_user_device_chain_checkpoint(db, &checkpoint).unwrap();
        let row = build_enrollment_row(
            origin,
            user_id,
            DeviceEnrollmentStatus::Enrolled,
            &device_keys,
            &[*epoch1_secret],
            i64::from(authored.version),
            &authored.state_hash,
            now_iso,
        )
        .unwrap();
        let saved = save_user_device_enrollment(db, &row, false).unwrap();
        DeviceEnrollmentOutcome::Enrolled {
            enrollment: saved,
            chain_version: authored.version,
            chain_state_hash: authored.state_hash,
            key_epoch_secrets: vec![epoch1_secret],
        }
    }

    /// Registers genesis (v1) when the server's chain is still empty, or runs
    /// [`enroll_user_device`] to append a subsequent device to the chain.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn seed_or_enroll_for_db<S: StoragePort + ?Sized, R: RngPort>(
        &mut self,
        db: &mut S,
        origin: &str,
        user_id: &str,
        root: &RootKeyMaterial,
        rng: &mut R,
        clock: &FixedClock,
        label: Option<&str>,
        descriptor: Option<&UserDeviceDescriptor>,
        now_iso: &str,
    ) -> DeviceEnrollmentOutcome {
        if self.links.is_empty() {
            return self
                .seed_genesis_for_db(db, origin, user_id, root, rng, label, descriptor, now_iso);
        }
        let mut client = SyncHttpClient::new(origin, self, clock).unwrap();
        client
            .set_session(SessionContext {
                user_id: user_id.to_owned(),
                token: "tok".to_owned(),
                issued_at_ms: clock.0,
                login_ws_ticket: None,
            })
            .unwrap();
        enroll_user_device(
            db,
            &mut client,
            &PureRustBulkCrypto,
            rng,
            user_id,
            root,
            label,
            descriptor,
            now_iso,
        )
        .unwrap()
    }
}

#[test]
fn enroll_user_device_refuses_empty_chain_without_creating_pending_or_genesis() {
    let dir = TempTestDir::new("auth-empty-chain-enroll");
    let mut db = open_chacha_db(&dir, "empty.db", 0x91);
    let mut rng = TestRng(91);
    let clock = FixedClock(1_775_000_000_000);
    let origin = "https://api.tearleads.test";
    let uid = "12121212-1212-4121-8121-121212121212";
    let root = gen_root_keys(&mut rng);
    let mut http = StatefulDeviceChainHttp::new();

    let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: uid.to_owned(),
            token: "tok-empty".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    let err = enroll_user_device(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        uid,
        &root,
        Some("FreshLaptop"),
        None,
        "2026-06-01T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::EmptyDeviceChain));
    assert!(!err.is_transient_failure());
    assert!(!err.is_transport_failure());
    assert!(!err.to_string().starts_with("protocol error:"));
    assert_eq!(http.put_count, 0);
    assert_eq!(http.links.len(), 0);
    assert_eq!(
        get_user_device_enrollment(&mut db, origin, uid).unwrap(),
        None
    );
    let sign_fp = hex_lower(&sha256_bytes(&root.signing_public_key));
    let rec_fp = hex_lower(&sha256_bytes(&root.recovery_public_key));
    assert_eq!(
        get_user_device_chain_checkpoint(&mut db, origin, uid, &sign_fp, &rec_fp).unwrap(),
        None
    );
}

struct EmptyRecoveryHttp {
    user_id: String,
    chain: StatefulDeviceChainHttp,
    logged_out: bool,
}

impl HttpPort for EmptyRecoveryHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        if request.method == HttpMethod::Post && request.url.ends_with("/auth/challenge") {
            return Ok(json_resp(200, &json!({ "challenge": "a".repeat(64) })));
        }
        if request.method == HttpMethod::Post && request.url.ends_with("/auth/verify") {
            return Ok(json_resp(
                200,
                &json!({
                    "authenticated": true,
                    "userId": self.user_id,
                    "token": "tok-recovery-temp",
                    "wsTicket": "ws-temp",
                    "organizationId": "org-personal",
                    "rootContainerId": "ctr-root",
                    "isRoot": true,
                }),
            ));
        }
        if request.method == HttpMethod::Post && request.url.ends_with("/auth/logout") {
            self.logged_out = true;
            return Ok(json_resp(200, &json!({ "loggedOut": true })));
        }
        self.chain.send(request)
    }
}

#[test]
fn recover_with_seed_phrase_refuses_empty_chain_without_persisting_or_authoring() {
    let phrase = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
    let parsed = read_seed_phrase(phrase).unwrap();
    let derived = derive_identity_key_pairs(&parsed.entropy).unwrap();
    let sign_fp = hex_lower(&sha256_bytes(&derived.signing_public_key));
    let rec_fp = hex_lower(&sha256_bytes(&derived.encapsulation_public_key));

    let dir = TempTestDir::new("auth-empty-chain-recovery");
    let mut db = open_chacha_db(&dir, "empty-rec.db", 0x92);
    let mut rng = TestRng(92);
    let clock = FixedClock(1_775_000_000_000);
    let origin = "https://api.tearleads.test";
    let uid = "34343434-3434-4343-8343-343434343434";
    let mut http = EmptyRecoveryHttp {
        user_id: uid.to_owned(),
        chain: StatefulDeviceChainHttp::new(),
        logged_out: false,
    };

    let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
    let err = recover_with_seed_phrase(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        phrase,
        &SeedPhraseRecoveryOptions {
            label: Some("RecoveredLaptop"),
            ..SeedPhraseRecoveryOptions::default()
        },
        "2026-06-01T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::EmptyDeviceChain));
    assert_eq!(http.chain.put_count, 0);
    assert_eq!(http.chain.links.len(), 0);
    assert!(http.logged_out);
    assert_eq!(
        get_user_device_enrollment(&mut db, origin, uid).unwrap(),
        None
    );
    assert_eq!(
        get_trusted_user_identity_pin(&mut db, origin, uid).unwrap(),
        None
    );
    assert_eq!(
        get_user_device_chain_checkpoint(&mut db, origin, uid, &sign_fp, &rec_fp).unwrap(),
        None
    );
}
