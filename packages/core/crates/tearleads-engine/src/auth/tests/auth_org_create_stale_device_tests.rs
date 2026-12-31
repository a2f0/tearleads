//! A removed device keeps the user's key from before its removal, so the first
//! keys of an organization are wrapped for the newest one only.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;
use tearleads_client::repos::containers::list_verified_organization_roots;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
use crate::admin::http::AdminHttpClient;
use crate::admin::policy_mutations::{PrincipalMemberEnvelope, unwrap_principal_secret_with_key};
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, RootKeyMaterial, decode_enrollment_keys,
    enroll_user_device,
};
use crate::auth::device_management::{
    DeviceMutationActor, RemoveUserDeviceInput, remove_user_device,
};
use crate::auth::register::{
    ProvisionOrganizationInput, ProvisionedOrganization, provision_organization,
};
use crate::auth::register_org_create::provision_with_enrollment;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::device_chain::{SyncUserDeviceChainParams, sync_user_device_chain};
use crate::sync::recipient_checkpoints::Recipient;
use crate::sync::tests::sync_container_stale_projection_helpers::{assert_refused, opened_with};
use crate::sync::tests::sync_container_test_helpers::{
    RecordedRequest, SplitMixRng, authed_mock_client,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};
use tearleads_core::keying::KeyingVerificationCode;

const ORIGIN: &str = "https://api.tearleads.test";
const USER: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW: &str = "2026-06-03T00:00:00.000Z";
const CLOCK: FixedClock = FixedClock(1_765_000_000_000);

/// Serves the user's device chain and records each organization it is asked to
/// create.
struct Server {
    chain: StatefulDeviceChainHttp,
    created: Vec<RecordedRequest>,
    key_reads: usize,
    /// Answers to `POST /organizations`, the last one first. None left means 503.
    answers: Vec<HttpResponse>,
    /// Creates the organization once no answer is left.
    commits: bool,
    /// Refuses to hand out the user's keys.
    withholds_keys: bool,
}

impl HttpPort for Server {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        if request.method == HttpMethod::Post && request.url.ends_with("/organizations") {
            self.created.push(RecordedRequest {
                url: request.url.clone(),
                body: serde_json::from_slice(&request.body).ok(),
            });
            return Ok(match self.answers.pop() {
                Some(answer) => answer,
                None if self.commits => committed(self.created.last().unwrap()),
                None => json_resp(503, &json!({ "error": "down" })),
            });
        }
        if request.url.ends_with("/auth/device-state/keys") {
            self.key_reads += 1;
            if self.withholds_keys {
                return Ok(json_resp(403, &json!({ "error": "no envelope" })));
            }
        }
        self.chain.send(request)
    }
}

/// A user's devices: the one under test, and the phone that removes devices.
struct Devices {
    server: Server,
    root: RootKeyMaterial,
    rng: TestRng,
    dir: TempTestDir,
    db: NativeSqliteConnection,
    phone: NativeSqliteConnection,
    /// The user's key while every device was still there.
    first_key: Zeroizing<[u8; 32]>,
}

impl Devices {
    fn new(name: &str) -> Self {
        let mut rng = TestRng(51);
        let root = gen_root_keys(&mut rng);
        let dir = TempTestDir::new(name);
        let mut devices = Self {
            server: Server {
                chain: StatefulDeviceChainHttp::new(),
                created: Vec::new(),
                key_reads: 0,
                answers: Vec::new(),
                commits: false,
                withholds_keys: false,
            },
            root,
            rng,
            db: open_chacha_db(&dir, "this.db", 0x11),
            phone: open_chacha_db(&dir, "phone.db", 0x22),
            dir,
            first_key: Zeroizing::new([0; 32]),
        };
        let mut db = open_chacha_db(&devices.dir, "enrolling.db", 0x44);
        std::mem::swap(&mut db, &mut devices.db);
        devices.first_key = devices.enroll(&mut db).1;
        std::mem::swap(&mut db, &mut devices.db);
        std::mem::swap(&mut db, &mut devices.phone);
        let _ = devices.enroll(&mut db);
        std::mem::swap(&mut db, &mut devices.phone);
        devices
    }

    /// Adds a device that keeps its rows in `db`: its id and the user's newest key.
    fn enroll(&mut self, db: &mut NativeSqliteConnection) -> (String, Zeroizing<[u8; 32]>) {
        let enroll_input = EnrollUserDeviceInput {
            user_id: USER,
            root_keys: &self.root,
            label: None,
            descriptor: None,
            now_iso: NOW,
        };
        let outcome = if self.server.chain.links.is_empty() {
            self.server
                .chain
                .seed_genesis_for_db(db, ORIGIN, &mut self.rng, &enroll_input)
        } else {
            enroll_user_device(
                db,
                &mut authed_mock_client(&mut self.server, &CLOCK),
                &PureRustBulkCrypto,
                &mut self.rng,
                &enroll_input,
            )
            .unwrap()
        };
        let DeviceEnrollmentOutcome::Enrolled {
            enrollment,
            mut key_epoch_secrets,
            ..
        } = outcome
        else {
            panic!("not enrolled");
        };
        (enrollment.device_id, key_epoch_secrets.pop().unwrap())
    }

    /// The phone removes `device_id`. Returns the user's new key.
    fn remove(&mut self, device_id: &str) -> Zeroizing<[u8; 32]> {
        let keys = decode_enrollment_keys(&row(&mut self.phone)).unwrap();
        remove_user_device(
            &mut self.phone,
            &mut authed_mock_client(&mut self.server, &CLOCK),
            &PureRustBulkCrypto,
            &mut self.rng,
            &RemoveUserDeviceInput {
                user_id: USER,
                root_signing_public_key: &self.root.signing_public_key,
                root_recovery_public_key: &self.root.recovery_public_key,
                actor: DeviceMutationActor::device(&keys, None),
                target_device_id: device_id,
                now_iso: NOW,
            },
        )
        .unwrap()
        .key_epoch_secrets
        .pop()
        .unwrap()
    }

    /// A tablet is added and removed again. Returns the user's new key.
    fn remove_a_tablet(&mut self) -> Zeroizing<[u8; 32]> {
        let mut tablet = open_chacha_db(&self.dir, "tablet.db", 0x33);
        let (tablet, _) = self.enroll(&mut tablet);
        self.remove(&tablet)
    }

    /// Any other read of the user's devices, which leaves the stored key alone.
    fn follow_the_chain(&mut self) {
        let _ = sync_user_device_chain(
            &mut self.db,
            &mut authed_mock_client(&mut self.server, &CLOCK),
            SyncUserDeviceChainParams {
                user_id: USER,
                root_signing_public_key: &self.root.signing_public_key,
                root_recovery_public_key: &self.root.recovery_public_key,
                starting_chain: None,
                now_iso: NOW,
            },
        )
        .unwrap();
    }

    fn create_organization(&mut self) -> Result<ProvisionedOrganization, SyncError> {
        self.server.key_reads = 0;
        // Other random numbers each time, so that only a stored request keeps its ids.
        let seed = 100 + u64::try_from(self.server.created.len()).unwrap();
        let client = authed_mock_client(&mut self.server, &CLOCK);
        provision_organization(
            &mut self.db,
            &mut AdminHttpClient::from_sync_client(client),
            &PureRustBulkCrypto,
            &mut SplitMixRng(seed),
            &GARDEN,
        )
    }
}

const GARDEN: ProvisionOrganizationInput<'static> = ProvisionOrganizationInput {
    user_id: USER,
    organization_profile_name: Some("Garden"),
    roster_profile_nickname: None,
    system_containers: &[],
    replaces_organization_id: None,
    #[cfg(feature = "billing")]
    native_subscription_restore: false,
    now_iso: NOW,
};

fn row(db: &mut NativeSqliteConnection) -> UserDeviceEnrollment {
    get_user_device_enrollment(db, ORIGIN, USER)
        .unwrap()
        .unwrap()
}

/// How many container keys in `request` the user key from `secret` opens, by way
/// of the group secrets wrapped for it.
fn containers_opened(request: &RecordedRequest, secret: &[u8; 32]) -> usize {
    let user_key = derive_user_encryption_key_pair(secret).unwrap().secret_key;
    let body = request.body.as_ref().unwrap();
    ["initialAdminGroup", "initialMemberGroup"]
        .iter()
        .filter_map(|group| {
            let policy = &body[group]["initialGroupPolicy"];
            let text = |value: &Value, name: &str| value[name].as_str().unwrap().to_owned();
            let envelopes: Vec<_> = policy["memberEnvelopes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|envelope| PrincipalMemberEnvelope {
                    user_id: text(envelope, "userId"),
                    user_device_state_hash: text(envelope, "userDeviceStateHash"),
                    user_key_epoch: envelope["userKeyEpoch"].as_u64().unwrap(),
                    member_key_fingerprint: text(envelope, "memberKeyFingerprint"),
                    kem_cipher_text: text(envelope, "kemCipherText"),
                    wrapped_key: text(envelope, "wrappedKey"),
                })
                .collect();
            let state = &policy["state"];
            let public_key = text(state, "encapsulationPublicKey");
            let secret =
                unwrap_principal_secret_with_key(&envelopes, &user_key, &public_key).ok()?;
            let fingerprint = text(state, "keyFingerprint");
            Some(opened_with(
                std::slice::from_ref(request),
                &[(&secret, &fingerprint)],
            ))
        })
        .sum()
}

#[test]
fn an_organization_is_created_with_the_key_from_after_a_removal() {
    let mut devices = Devices::new("org-create-removed-tablet");
    let new_key = devices.remove_a_tablet();
    devices.follow_the_chain();
    let _ = devices.create_organization().unwrap_err();

    let [request] = devices.server.created.as_slice() else {
        panic!("{} requests", devices.server.created.len());
    };
    assert_eq!(containers_opened(request, &devices.first_key), 0);
    assert_eq!(containers_opened(request, &new_key), 5);
    assert_eq!(row(&mut devices.db).chain_version, 4);
}

/// The functions that wrap the keys check for themselves which key they were given.
#[test]
fn an_older_enrollment_cannot_be_passed_to_the_author() {
    let mut devices = Devices::new("org-create-older-enrollment");
    let older = row(&mut devices.db);
    let _ = devices.remove_a_tablet();
    devices.follow_the_chain();
    let refused = provision_with_enrollment(
        &mut devices.db,
        &mut AdminHttpClient::from_sync_client(authed_mock_client(&mut devices.server, &CLOCK)),
        &PureRustBulkCrypto,
        &mut SplitMixRng(7),
        &GARDEN,
        &older,
    )
    .map(drop);
    assert!(
        matches!(&refused, Err(SyncError::RecipientBehind(Recipient::User(id))) if id == USER),
        "{refused:?}"
    );
    assert!(devices.server.created.is_empty());
}

#[test]
fn a_device_that_was_removed_itself_gets_no_key_and_creates_nothing() {
    for knows in [true, false] {
        let mut devices = Devices::new("org-create-removed-itself");
        let this = row(&mut devices.db).device_id;
        let _ = devices.remove(&this);
        if knows {
            devices.follow_the_chain();
        } else {
            // It learns of it from a server that asks for the new key. The API answers
            // a removed device with 401 or 403.
            devices.server.answers = vec![stale_epoch()];
        }
        let err = devices.create_organization().unwrap_err();

        assert!(err.to_string().contains("was removed"), "{err}");
        assert_eq!(devices.server.created.len(), usize::from(!knows));
        assert_eq!(devices.server.key_reads, 0);
        let row = row(&mut devices.db);
        assert_eq!(row.status, DeviceEnrollmentStatus::Removed);
        assert_eq!(row.key_epoch_secrets, "[]");
    }
}

#[test]
fn nothing_is_created_if_the_server_withholds_the_newer_state_or_key() {
    let mut devices = Devices::new("org-create-withheld-state");
    let _ = devices.remove_a_tablet();
    devices.follow_the_chain();
    let chain = &mut devices.server.chain;
    let _ = chain.links.pop();
    let older = json!({ "userId": USER, "version": 3, "stateHash": chain.links[2]["stateHash"] });
    chain.head = Some(older);
    assert_refused(
        "older chain",
        devices.create_organization().map(drop),
        KeyingVerificationCode::Rollback,
    );
    assert!(devices.server.created.is_empty());

    let mut devices = Devices::new("org-create-withheld-key");
    let _ = devices.remove_a_tablet();
    devices.follow_the_chain();
    devices.server.withholds_keys = true;
    let err = devices.create_organization().unwrap_err();
    assert!(
        matches!(&err, SyncError::RecipientBehind(Recipient::User(id)) if id == USER),
        "{err}"
    );
    assert!(devices.server.created.is_empty());
}

fn stale_epoch() -> HttpResponse {
    json_resp(
        409,
        &json!({ "code": "user_key_epoch_stale", "error": "refresh device chain" }),
    )
}

#[test]
fn a_key_that_the_server_calls_stale_is_read_again_once() {
    let mut devices = Devices::new("org-create-server-stale");
    let new_key = devices.remove_a_tablet();
    devices.server.answers = vec![stale_epoch()];
    let _ = devices.create_organization().unwrap_err();
    let created = &devices.server.created;
    assert_eq!(created.len(), 2);
    assert_eq!(containers_opened(&created[1], &devices.first_key), 0);
    assert_eq!(containers_opened(&created[1], &new_key), 5);

    devices.server.created.clear();
    devices.server.answers = vec![stale_epoch(), stale_epoch(), stale_epoch()];
    let err = devices.create_organization().unwrap_err();
    assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 409));
    assert_eq!(devices.server.created.len(), 2);
}

/// The server's answer to a request that it accepts.
fn committed(request: &RecordedRequest) -> HttpResponse {
    let asked = request.body.as_ref().unwrap();
    json_resp(
        200,
        &json!({
            "organizationId": asked["organizationId"],
            "organizationMetadataContainerId": "ctr-metadata",
            "rootBundleDigest": "a".repeat(64),
            "rootContainerId": asked["rootContainerId"],
            "rootMetadataAccessEpoch": 1,
            "rootMetadataAccessStateHash": "b".repeat(64),
            "rootMetadataDocumentId": "doc-root",
            "userId": USER,
        }),
    )
}

#[test]
fn an_organization_created_after_a_refusal_is_kept_and_its_request_dropped() {
    let mut devices = Devices::new("org-create-after-refusal");
    let _ = devices.remove_a_tablet();
    devices.server.answers = vec![stale_epoch()];
    devices.server.commits = true;
    let first = devices.create_organization().unwrap();
    let id = &devices.server.created[1].body.as_ref().unwrap()["organizationId"];
    assert_eq!(id, first.organization_id.as_str());
    let held =
        get_principal_policy_checkpoint(&mut devices.db, "organization", &first.organization_id);
    assert!(held.unwrap().is_some());
    // Its root takes new documents at once: this device has just signed it.
    let roots =
        list_verified_organization_roots(&mut devices.db, &first.organization_id, Some(USER));
    let signed = &devices.server.created[1].body.as_ref().unwrap()["rootContainerId"];
    assert_eq!(roots.unwrap(), [signed.as_str().unwrap()]);

    let second = devices.create_organization().unwrap();
    assert_eq!(devices.server.created.len(), 3);
    assert_ne!(first.organization_id, second.organization_id);
}

#[test]
fn a_request_stored_before_a_removal_is_not_sent_after_it() {
    let mut devices = Devices::new("org-create-stored-request");
    let _ = devices.create_organization().unwrap_err();
    let _ = devices.create_organization().unwrap_err();
    let id = |request: &RecordedRequest| request.body.as_ref().unwrap()["organizationId"].clone();
    let created = &devices.server.created;
    assert_eq!(id(&created[0]), id(&created[1]), "sent again as stored");

    let new_key = devices.remove_a_tablet();
    devices.follow_the_chain();
    let _ = devices.create_organization().unwrap_err();
    let request = &devices.server.created[2];
    assert_ne!(id(request), id(&devices.server.created[0]));
    assert_eq!(containers_opened(request, &devices.first_key), 0);
    assert_eq!(containers_opened(request, &new_key), 5);
}

#[test]
fn a_device_that_was_only_added_changes_no_key() {
    let mut devices = Devices::new("org-create-added-device");
    devices.follow_the_chain();
    let _ = devices.create_organization().unwrap_err();
    assert_eq!(devices.server.key_reads, 0);
    let request = &devices.server.created[0];
    assert_eq!(containers_opened(request, &devices.first_key), 5);
    assert_eq!(row(&mut devices.db).chain_version, 2);
}
