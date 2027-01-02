#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::{
    get_access_manifest_checkpoint, get_principal_policy_checkpoint,
};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin, get_user_device_chain_checkpoint,
};
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::StringMap;
use tearleads_core::envelope::dek::{WrappedDekRef, unwrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::container::access::AccessEvent;
use tearleads_core::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use tearleads_core::keying::device::envelopes::user_key_envelopes_matching_state;
use tearleads_core::keying::device::keyring::SealedUserKeyring;
use tearleads_core::keying::principal::verify_signed_principal_state;
use tearleads_core::keying::{Obligations, read_artifact};

use super::auth_device_enrollment_tests::gen_root_keys;
use crate::admin::policy_types::PrincipalHeadRef;
use crate::auth::device_keys::{UserDeviceDescriptor, UserDevicePlatform};
use crate::auth::register::{
    LEGAL_TERMS_OUTDATED_ERROR_CODE, LEGAL_TERMS_VERSION, ProvisionedSystemContainerSpec,
    RegisterUserInput, RegisterUserOutcome, register_user,
};
use crate::auth::register_policies::{BuiltPrincipalPolicy, persist_founding_principal_policies};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{read_document_kind, read_raw_structured_fields};
use crate::crdt::{create_document, import_updates};
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::crypto_kek::unwrap_container_kek_parent_wrap;
use crate::sync::crypto_records::{DocumentUpdateRecordMeta, decrypt_document_loro_update};
use crate::sync::http::SyncHttpClient;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::sync::{SyncError, artifact_from_json, hex_lower, verify_obligations};
use crate::test_support::{FixedClock, TempTestDir, TestRng, assert_own_root, open_chacha_db};

pub(crate) struct RegisterCaptureHttp {
    pub(crate) captured_body: Option<Value>,
}

impl HttpPort for RegisterCaptureHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        assert_eq!(request.method, HttpMethod::Post);
        assert!(request.url.ends_with("/auth/register"));
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        let upd_id = |node: &Value, key: &str| node[key]["outgoingUpdates"][0]["id"].clone();
        let resp = json!({
            "userId": body["userId"],
            "organizationId": body["organizationId"],
            "rootContainerId": body["rootContainerId"],
            "rootBundleDigest": "ab".repeat(32),
            "rootMetadataDocumentId": body["rootContainerId"],
            "rootMetadataAccessEpoch": 1,
            "rootMetadataAccessStateHash": body["initialRootMetadataDocument"]["expectedManifestHash"],
            "organizationMetadataContainerId": body["initialOrganizationMetadataContainer"]["container"]["event"]["objectId"],
            "committedCoreMetadataUpdateIds": [
                upd_id(&body["initialRootMetadataDocument"], "initialSync"),
                upd_id(&body["initialOrganizationMetadataContainer"], "initialMetadataSync"),
            ],
            "committedProfileUpdateIds": [
                upd_id(&body["initialOrganizationProfileDocument"], "initialSync"),
                upd_id(&body["initialRosterProfileDocument"], "initialSync"),
            ],
            "commitLsn": "0/16B3748",
            "commitLsnMode": "tracked",
            "challenge": "de".repeat(32),
            // Only the first of the custom containers.
            "systemContainers": body["initialSystemContainers"].as_array().into_iter().flatten().take(1)
                .map(|created| json!({
                    "container": { "containerId": created["container"]["event"]["objectId"] },
                }))
                .collect::<Vec<_>>(),
        });
        self.captured_body = Some(body);
        Ok(json_resp(201, &resp))
    }
}

#[test]
fn register_user_verifies_every_artifact_decrypts_loro_seeds_and_persists_sqlite() {
    let dir = TempTestDir::new("auth-register");
    let mut db = open_chacha_db(&dir, "reg.db", 0x61);
    let mut rng = TestRng(23);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);
    let origin = "https://api.tearleads.test";
    let now = "2026-06-01T00:00:00.000Z";
    let root = gen_root_keys(&mut rng);
    let mut http = RegisterCaptureHttp {
        captured_body: None,
    };

    let custom = ["trash", "contacts"].map(|name| ProvisionedSystemContainerSpec {
        slot_namespace: format!("tearleads.{name}"),
        name: if name == "trash" { "Trash" } else { "Contacts" }.to_owned(),
        icon: Some(name.to_owned()),
    });
    let desc = UserDeviceDescriptor {
        platform: UserDevicePlatform::Desktop,
        os: Some("macOS".to_owned()),
    };

    let registered = {
        let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
        let out = register_user(
            &mut db,
            &mut client,
            &crypto,
            &mut rng,
            &RegisterUserInput {
                root_keys: &root,
                accepted_legal_terms_version: LEGAL_TERMS_VERSION,
                user_id: None,
                root_container_id: None,
                device_label: Some("Primary Mac"),
                device_descriptor: Some(&desc),
                organization_profile_name: Some("My Vault"),
                roster_profile_nickname: Some("Alice"),
                system_containers: &custom,
                now_iso: now,
            },
        )
        .unwrap();
        let RegisterUserOutcome::Registered(reg) = out else {
            panic!("expected Registered");
        };
        *reg
    };
    assert_eq!(registered.commit_lsn.as_deref(), Some("0/16B3748"));
    assert_eq!(registered.commit_lsn_mode, "tracked");
    assert_eq!(registered.login_challenge, "de".repeat(32));

    let body = http
        .captured_body
        .expect("captured POST /auth/register body");
    assert_eq!(body["acceptedLegalTermsVersion"], LEGAL_TERMS_VERSION);

    let admin_sk = assert_genesis_device_and_policies(&body, &registered, &root);
    let (trash_cid, roster_cid) = assert_containers_and_loro_seed(&body, &registered, &admin_sk);
    assert_registration_sqlite_state(&mut db, origin, &registered, &root, trash_cid, roster_cid);
    // The server named the first custom container as created, and not the second.
    for (container, is_committed) in [(0, true), (1, false)] {
        let event = &body["initialSystemContainers"][container]["container"]["event"];
        let id = event["objectId"].as_str().unwrap();
        let metadata = get_document(&mut db, "container-metadata", id);
        let committed = metadata.unwrap().unwrap().committed_version;
        assert_eq!(committed.is_some(), is_committed, "container {container}");
    }
}

fn assert_genesis_device_and_policies(
    body: &Value,
    registered: &crate::auth::register::RegisteredIdentity,
    root: &crate::auth::device_enrollment::RootKeyMaterial,
) -> Vec<u8> {
    let identity = RootIdentity::new(
        &registered.user_id,
        &root.signing_public_key,
        &root.recovery_public_key,
    );
    let mut run = ChainRun::start(&identity, None, ChainMode::Chain).unwrap();
    let mut obs = Obligations::new();
    let link_art = artifact_from_json(&body["initialUserDeviceState"]["link"]).unwrap();
    read_artifact(Some(&link_art), "link", |v| run.advance(v, &mut obs))
        .unwrap()
        .unwrap();
    verify_obligations(&obs).unwrap();
    let adv = run.finish().unwrap();
    let head = adv.head.as_ref().unwrap();
    let env_art = artifact_from_json(&body["initialUserDeviceState"]["keyEnvelopes"]).unwrap();
    read_artifact(Some(&env_art), "envs", |v| {
        user_key_envelopes_matching_state(head, v)
    })
    .unwrap()
    .unwrap();
    let kr_art = artifact_from_json(&body["initialUserDeviceState"]["sealedUserKeyring"]).unwrap();
    assert!(
        read_artifact(Some(&kr_art), "kr", |v| {
            SealedUserKeyring::matching_state(head, v)
        })
        .unwrap()
        .unwrap()
        .is_none()
    );

    for st in [
        &body["initialAdminGroup"]["initialGroupPolicy"]["state"],
        &body["initialMemberGroup"]["initialGroupPolicy"]["state"],
        &body["initialOrganizationPolicy"]["state"],
    ] {
        assert!(
            st["signerDeviceId"]
                .as_str()
                .unwrap()
                .starts_with("signing-key:")
        );
        let art = artifact_from_json(st).unwrap();
        let mut p_obs = Obligations::new();
        read_artifact(Some(&art), "state", |v| {
            verify_signed_principal_state(v, &root.signing_public_key, &mut p_obs).map(|_| ())
        })
        .unwrap()
        .unwrap();
        verify_obligations(&p_obs).unwrap();
    }

    let user_enc_pair =
        derive_user_encryption_key_pair(&registered.user_key_epoch1_secret).unwrap();
    let admin_env = &body["initialAdminGroup"]["initialGroupPolicy"]["memberEnvelopes"][0];
    unwrap_dek(
        [WrappedDekRef {
            key_fingerprint: admin_env["memberKeyFingerprint"].as_str().unwrap(),
            kem_ciphertext: &decode_canonical_base64(admin_env["kemCipherText"].as_str().unwrap())
                .unwrap(),
            wrapped_key: &decode_canonical_base64(admin_env["wrappedKey"].as_str().unwrap())
                .unwrap(),
        }],
        &user_enc_pair.secret_key,
    )
    .unwrap()
    .to_vec()
}

fn assert_roster_profile_root_and_seed<'a>(
    body: &'a Value,
    registered: &crate::auth::register::RegisteredIdentity,
    admin_sk: &[u8],
) -> &'a str {
    let crypto = PureRustBulkCrypto;
    let roster_req = &body["initialRosterProfileContainer"];
    let roster_cid = roster_req["container"]["event"]["objectId"]
        .as_str()
        .unwrap();
    assert!(roster_req["container"]["body"]["parentContainerId"].is_null());
    let roster_wraps = roster_req["container"]["wraps"].as_array().unwrap();
    assert_eq!(roster_wraps.len(), 2);
    let admin_group_id = body["initialAdminGroup"]["groupId"].as_str().unwrap();
    let roster_admin_wrap = roster_wraps
        .iter()
        .find(|w| w["recipientId"].as_str() == Some(admin_group_id))
        .expect("roster container admin wrap");
    let roster_kek_raw = unwrap_dek(
        [WrappedDekRef {
            key_fingerprint: roster_admin_wrap["recipientKeyFingerprint"]
                .as_str()
                .unwrap(),
            kem_ciphertext: &decode_canonical_base64(
                roster_admin_wrap["kemCipherText"].as_str().unwrap(),
            )
            .unwrap(),
            wrapped_key: &decode_canonical_base64(
                roster_admin_wrap["wrappedKey"].as_str().unwrap(),
            )
            .unwrap(),
        }],
        admin_sk,
    )
    .unwrap();
    let roster_kek =
        zeroize::Zeroizing::new(<[u8; 32]>::try_from(roster_kek_raw.as_slice()).unwrap());
    let roster_epoch_id = roster_req["container"]["keyEpoch"]["id"].as_str().unwrap();
    let mut keks = StringMap::new();
    keks.insert(roster_epoch_id.to_owned(), roster_kek);
    let roster_doc = &body["initialRosterProfileDocument"];
    let roster_doc_id = roster_doc["contentKeyBundle"]["signedBundle"]["documentId"]
        .as_str()
        .unwrap();
    let roster_doc_key = unwrap_document_dek_from_targets(
        roster_doc_id,
        1,
        roster_doc["contentKeyBundle"]["contentKeyCommitment"]
            .as_str()
            .unwrap(),
        roster_doc["contentKeyBundle"]["targets"].as_array(),
        &keks,
    )
    .unwrap()
    .unwrap();
    let seed_upd = &roster_doc["initialSync"]["outgoingUpdates"][0];
    let plaintext = decrypt_document_loro_update(
        &crypto,
        &roster_doc_key,
        &DocumentUpdateRecordMeta {
            organization_id: &registered.organization_id,
            document_id: roster_doc_id,
            content_key_epoch: 1,
            update_id: seed_upd["id"].as_str().unwrap(),
            partial_start_vv: seed_upd["partialStartVersionVector"].as_str().unwrap(),
            partial_end_vv: seed_upd["partialEndVersionVector"].as_str().unwrap(),
            dependency_vv: seed_upd["dependencyVersionVector"].as_str().unwrap(),
        },
        seed_upd["plaintextHash"].as_str().unwrap(),
        seed_upd["encryptedData"].as_str().unwrap(),
    )
    .unwrap();
    let loro_doc = create_document(b"verify-peer").unwrap();
    import_updates(&loro_doc, &[plaintext.as_slice()]).unwrap();
    assert_eq!(read_document_kind(&loro_doc), "contact");
    let fields = read_raw_structured_fields(&loro_doc);
    assert_eq!(
        fields.get("nickname"),
        Some(&tearleads_client::projectors::RawFieldValue::String(
            "Alice".to_owned()
        ))
    );
    roster_cid
}

fn assert_containers_and_loro_seed<'a>(
    body: &'a Value,
    registered: &crate::auth::register::RegisteredIdentity,
    admin_sk: &[u8],
) -> (&'a str, &'a str) {
    let root_wrap = &body["initialRootContainer"]["wraps"][0];
    let root_kek_raw = unwrap_dek(
        [WrappedDekRef {
            key_fingerprint: root_wrap["recipientKeyFingerprint"].as_str().unwrap(),
            kem_ciphertext: &decode_canonical_base64(root_wrap["kemCipherText"].as_str().unwrap())
                .unwrap(),
            wrapped_key: &decode_canonical_base64(root_wrap["wrappedKey"].as_str().unwrap())
                .unwrap(),
        }],
        admin_sk,
    )
    .unwrap();
    let root_kek: [u8; 32] = root_kek_raw.as_slice().try_into().unwrap();

    let trash_req = &body["initialSystemContainers"][0];
    assert_principal_policy_ref_versions(body, trash_req);
    let trash_cid = trash_req["container"]["event"]["objectId"]
        .as_str()
        .unwrap();
    let trash_wrap = &trash_req["container"]["wraps"][0];
    let trash_kek = unwrap_container_kek_parent_wrap(
        &registered.root_container_id,
        &root_kek,
        trash_wrap["kemCipherText"].as_str().unwrap(),
        trash_wrap["wrappedKey"].as_str().unwrap(),
    )
    .unwrap();
    assert_ne!(*trash_kek, [0_u8; 32]);

    let roster_cid = assert_roster_profile_root_and_seed(body, registered, admin_sk);
    for ev in [
        &body["initialRootContainer"]["event"],
        &trash_req["container"]["event"],
    ] {
        let art = artifact_from_json(ev).unwrap();
        read_artifact(Some(&art), "ev", |v| AccessEvent::normalize(v).map(|_| ()))
            .unwrap()
            .unwrap();
    }
    (trash_cid, roster_cid)
}

fn assert_principal_policy_ref_versions(body: &Value, trash_req: &Value) {
    for req in [
        &body["initialRootContainer"],
        &body["initialOrganizationMetadataContainer"]["container"],
        &body["initialRosterProfileContainer"]["container"],
        &trash_req["container"],
    ] {
        let refs = req["principalPolicyRefs"].as_array().unwrap();
        assert!(!refs.is_empty() && refs.iter().all(|r| r["version"].as_u64() == Some(1)));
    }
}

fn assert_registration_sqlite_state(
    db: &mut impl tearleads_client::ports::StoragePort,
    origin: &str,
    registered: &crate::auth::register::RegisteredIdentity,
    root: &crate::auth::device_enrollment::RootKeyMaterial,
    trash_cid: &str,
    roster_cid: &str,
) {
    let pin = get_trusted_user_identity_pin(db, origin, &registered.user_id)
        .unwrap()
        .unwrap();
    assert_eq!(pin.provenance, IdentityPinProvenance::SelfPin);
    assert_own_root(db, registered);
    let dev_cp = get_user_device_chain_checkpoint(
        db,
        origin,
        &registered.user_id,
        &hex_lower(&sha256_bytes(&root.signing_public_key)),
        &hex_lower(&sha256_bytes(&root.recovery_public_key)),
    )
    .unwrap()
    .unwrap();
    assert_eq!(dev_cp.version, 1);
    let enr = get_user_device_enrollment(db, origin, &registered.user_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        (enr.status, enr.device_id.as_str()),
        (
            DeviceEnrollmentStatus::Enrolled,
            registered.device_keys.device_id.as_str()
        )
    );
    assert!(
        get_principal_policy_checkpoint(db, "organization", &registered.organization_id)
            .unwrap()
            .is_some()
    );
    assert!(
        get_current_principal_policy_bundle(db, "organization", &registered.organization_id)
            .unwrap()
            .is_some()
    );
    assert!(
        get_access_manifest_checkpoint(
            db,
            "container",
            &registered.organization_id,
            &registered.root_container_id
        )
        .unwrap()
        .is_some()
    );
    assert_eq!(
        get_container(db, trash_cid)
            .unwrap()
            .unwrap()
            .display_name
            .as_deref(),
        Some("Trash")
    );
    assert_eq!(
        get_container(db, roster_cid)
            .unwrap()
            .unwrap()
            .display_name
            .as_deref(),
        Some("Roster Profiles")
    );
    let root_doc_row = get_document(db, "container-metadata", &registered.root_container_id)
        .unwrap()
        .unwrap();
    assert_eq!(root_doc_row.last_commit_lsn.as_deref(), Some("0/16B3748"));
    assert!(root_doc_row.committed_version.is_some());
}

#[test]
fn register_user_handles_legal_terms_outdated_duplicate_key_and_invalid_lsn_without_persisting() {
    let dir = TempTestDir::new("auth-reg-errors");
    let mut db = open_chacha_db(&dir, "reg-err.db", 0x62);
    let mut rng = TestRng(31);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);
    let origin = "https://api.tearleads.test";
    let root = gen_root_keys(&mut rng);
    let uid = "44444444-4444-4444-8444-444444444444";

    let mut http = ScriptedHttp::new(vec![
        json_resp(
            409,
            &json!({
                "code": LEGAL_TERMS_OUTDATED_ERROR_CODE,
                "error": "Please accept the latest terms",
            }),
        ),
        json_resp(
            409,
            &json!({ "error": "Key already exists, try logging in" }),
        ),
        json_resp(
            201,
            &json!({
                "userId": uid,
                "organizationId": crate::auth::derive_registration_organization_id(
                    "55555555-5555-4555-8555-555555555555"
                ),
                "rootContainerId": "55555555-5555-4555-8555-555555555555",
                "rootMetadataDocumentId": "55555555-5555-4555-8555-555555555555",
                "organizationMetadataContainerId": "66666666-6666-4666-8666-666666666666",
                "rootBundleDigest": "ab".repeat(32),
                "challenge": "de".repeat(32),
                "commitLsn": "0/0",
                "commitLsnMode": "tracked",
            }),
        ),
    ]);
    let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();

    let run_reg = |db: &mut _,
                   client: &mut SyncHttpClient<'_, ScriptedHttp, FixedClock>,
                   rng: &mut TestRng,
                   terms: &str| {
        register_user(
            db,
            client,
            &crypto,
            rng,
            &RegisterUserInput {
                root_keys: &root,
                accepted_legal_terms_version: terms,
                user_id: Some(uid),
                root_container_id: Some("55555555-5555-4555-8555-555555555555"),
                device_label: None,
                device_descriptor: None,
                organization_profile_name: None,
                roster_profile_nickname: None,
                system_containers: &[],
                now_iso: "2026-06-01T00:00:00.000Z",
            },
        )
    };

    assert!(matches!(
        run_reg(&mut db, &mut client, &mut rng, "2025-01-01").unwrap(),
        RegisterUserOutcome::LegalTermsOutdated { ref accepted_version, .. }
            if accepted_version == "2025-01-01"
    ));
    assert!(matches!(
        run_reg(&mut db, &mut client, &mut rng, LEGAL_TERMS_VERSION).unwrap(),
        RegisterUserOutcome::DuplicateSigningKey { .. }
    ));
    assert!(matches!(
        run_reg(&mut db, &mut client, &mut rng, LEGAL_TERMS_VERSION).unwrap_err(),
        SyncError::Protocol(_)
    ));
    assert!(
        get_trusted_user_identity_pin(&mut db, origin, uid)
            .unwrap()
            .is_none()
    );
    assert!(
        get_user_device_enrollment(&mut db, origin, uid)
            .unwrap()
            .is_none()
    );
}

/// A policy with this request, whose secret key is sixteen bytes `0xcf`.
pub(crate) fn built_policy(request_json: Value) -> BuiltPrincipalPolicy {
    BuiltPrincipalPolicy {
        head: PrincipalHeadRef {
            principal_type: "group".to_owned(),
            principal_id: "11111111-2222-4333-8444-555555555555".to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: "a".repeat(64),
            key_fingerprint: "b".repeat(64),
        },
        encapsulation_public_key_b64: "AAAA".to_owned(),
        secret_key: zeroize::Zeroizing::new(vec![0xcf; 16]),
        request_json,
    }
}

#[test]
fn a_founding_policy_without_one_of_its_parts_is_not_stored() {
    let dir = TempTestDir::new("founding-policy-parts");
    let mut db = open_chacha_db(&dir, "parts.db", 0x63);
    let parts = [
        "state",
        "encryptedPayload",
        "projection",
        "grants",
        "memberEnvelopes",
    ];
    for missing in parts {
        let request: serde_json::Map<String, Value> = parts
            .into_iter()
            .filter(|part| *part != missing)
            .map(|part| (part.to_owned(), json!({})))
            .collect();
        let policy = built_policy(Value::Object(request));
        let (kind, id) = (&policy.head.principal_type, &policy.head.principal_id);
        let refused = persist_founding_principal_policies(
            &mut db,
            "99999999-8888-4777-8666-555555555555",
            &[&policy],
            "2026-04-01T00:00:00.000Z",
        )
        .unwrap_err()
        .to_string();
        assert!(refused.contains(&format!("has no {missing}")), "{refused}");
        let checkpoint = get_principal_policy_checkpoint(&mut db, kind, id).unwrap();
        assert!(checkpoint.is_none(), "{missing}: {checkpoint:?}");
        let bundle = get_current_principal_policy_bundle(&mut db, kind, id).unwrap();
        assert!(bundle.is_none(), "{missing}: {bundle:?}");
    }
}
