//! Field-level and negative decoder assertions for `RemoteAuthWorkflowRequest`.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::device_pairing_commitment;
use tearleads_core::keying::device::pairing::device_pairing_approval_tag;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::auth::device_keys::{
    GeneratedDeviceKeys, UserDeviceDescriptor, UserDevicePlatform,
};
use tearleads_engine::auth::device_pairing::{
    ApprovedPairingPayload, InitiatorPairingSession, InitiatorPairingState,
};
use tearleads_engine::auth::two_factor::TwoFactorMethod;
use tearleads_engine::sync::{artifact_from_json, hex_lower};
use tearleads_proto::engine::v1::{
    RemoteAuthWorkflowOperation, RemoteAuthWorkflowRequest, RemoteDeviceActorKind,
    RemoteDeviceDescriptor, RemoteDevicePlatform, RemoteProvisionedSystemContainer,
    RemoteTwoFactorInput, RemoteTwoFactorMethod,
};
use tearleads_proto::v1::ErrorCode;
use zeroize::Zeroizing;

use crate::commands_remote_auth_pairing_handoff::encode_approved_pairing_handoff;
use crate::commands_remote_auth_parse::{AuthWorkflowSpec, OwnedDeviceActor};
use crate::proto_remote_auth::decode_remote_auth_workflow_request;
use crate::tests_remote_auth_parse::{actor_with, req_with, sample_open_root_identity};

fn build_valid_pairing_handoff_json(pairing_id: &str) -> String {
    let (dev_sig_pub, dev_sig_sec) = ml_dsa87_keygen(&[0x11_u8; 32]).unwrap();
    let (dev_kem_pub, dev_kem_sec) = ml_kem1024_keygen(&[0x22_u8; 64]).unwrap();
    let (root_sig_pub, _) = ml_dsa87_keygen(&[0x33_u8; 32]).unwrap();
    let (root_kem_pub, _) = ml_kem1024_keygen(&[0x44_u8; 64]).unwrap();
    let device_id = "22222222-2222-4222-8222-222222222222".to_owned();
    let user_id = "11111111-1111-4111-8111-111111111111".to_owned();
    let head_state_hash = "ab".repeat(32);
    let pairing_nonce_hex = "cd".repeat(16);

    let comm_art = artifact_from_json(&json!({
        "pairingId": pairing_id,
        "deviceId": device_id,
        "signingPublicKey": encode_canonical_base64(&dev_sig_pub),
        "encapsulationPublicKey": encode_canonical_base64(&dev_kem_pub),
    }))
    .unwrap();
    let commitment_hex = hex_lower(
        &read_artifact(
            Some(&comm_art),
            "pairingCommitment",
            device_pairing_commitment,
        )
        .unwrap()
        .unwrap(),
    );
    let approval_art = artifact_from_json(&json!({
        "pairingId": pairing_id,
        "userId": user_id,
        "rootSigningPublicKey": encode_canonical_base64(&root_sig_pub),
        "rootRecoveryPublicKey": encode_canonical_base64(&root_kem_pub),
        "headStateHash": head_state_hash,
    }))
    .unwrap();
    let approval_tag = hex_lower(
        &*read_artifact(Some(&approval_art), "pairingApproval", |val| {
            device_pairing_approval_tag(val, &pairing_nonce_hex)
        })
        .unwrap()
        .unwrap(),
    );

    let session = InitiatorPairingSession {
        state: InitiatorPairingState::Approved(ApprovedPairingPayload {
            user_id,
            root_signing_public_key: root_sig_pub,
            root_recovery_public_key: root_kem_pub,
            head_state_hash,
            approval_tag,
            expires_at: "2030-01-01T00:00:00.000Z".to_owned(),
        }),
        device_keys: GeneratedDeviceKeys {
            device_id,
            signing_public_key: dev_sig_pub,
            signing_secret_key: Zeroizing::new(dev_sig_sec),
            encapsulation_public_key: dev_kem_pub,
            encapsulation_secret_key: Zeroizing::new(dev_kem_sec),
        },
        pairing_nonce_hex: Zeroizing::new(pairing_nonce_hex),
        pairing_id: pairing_id.to_owned(),
        status_token: Zeroizing::new("ef".repeat(16)),
        commitment_hex,
        token: Zeroizing::new("tlpair_test_token".to_owned()),
        sas_code: "1234-5678".to_owned(),
        expires_at: "2030-01-01T00:00:00.000Z".to_owned(),
    };
    encode_approved_pairing_handoff(&session)
        .unwrap()
        .to_string()
}

fn set_recovery_two_factor(r: &mut RemoteAuthWorkflowRequest, device_token: &str) {
    r.two_factor = Some(RemoteTwoFactorInput {
        code: "654321".to_owned(),
        method: RemoteTwoFactorMethod::RecoveryCode.into(),
        remember_device: true,
        single_use_device_token: true,
    });
    r.two_factor_device_token = Some(device_token.to_owned());
    r.install_session = Some(false);
}

#[test]
fn typed_decoder_preserves_security_bearing_login_fields() {
    let open = sample_open_root_identity();
    let login_explicit = decode_remote_auth_workflow_request(
        &req_with(RemoteAuthWorkflowOperation::Login, |r| {
            r.user_id = Some("u-explicit".to_owned());
            r.root_signing_key_fingerprint = Some(open.signing_fingerprint().to_owned());
            r.use_open_root_identity = true;
            r.descriptor = Some(RemoteDeviceDescriptor {
                platform: RemoteDevicePlatform::Desktop.into(),
                os: Some("macOS 15".to_owned()),
            });
            r.challenge_hex = Some("deadbeef".to_owned());
            set_recovery_two_factor(r, "tf-dev-tok");
        }),
        Some(&open),
    )
    .unwrap();
    let AuthWorkflowSpec::Login {
        offer,
        challenge_hex,
        two_factor,
        two_factor_device_token,
        install_session,
        ..
    } = login_explicit
    else {
        panic!("expected Login");
    };
    assert_eq!(offer.user_id.as_deref(), Some("u-explicit"));
    assert!(!offer.add_device && !offer.sign_in_only);
    let kept = offer
        .root_keys
        .expect("root keys resolved from open identity");
    assert_eq!(kept.signing_public_key, open.keys().signing_public_key);
    assert_eq!(*kept.signing_secret_key, *open.keys().signing_secret_key);
    assert_eq!(kept.recovery_public_key, open.keys().recovery_public_key);
    assert_eq!(*kept.recovery_secret_key, *open.keys().recovery_secret_key);
    let described = offer.descriptor.expect("descriptor preserved");
    assert_eq!(described.os.as_deref(), Some("macOS 15"));
    assert_eq!(challenge_hex.as_deref(), Some("deadbeef"));
    let tf_decoded = two_factor.expect("two_factor preserved");
    assert_eq!(tf_decoded.code.as_str(), "654321");
    assert_eq!(tf_decoded.method, TwoFactorMethod::RecoveryCode);
    assert!(tf_decoded.remember_device);
    assert!(tf_decoded.single_use_device_token);
    assert_eq!(
        two_factor_device_token.as_deref().map(String::as_str),
        Some("tf-dev-tok")
    );
    assert_eq!(install_session, Some(false));

    let login_offered = decode_remote_auth_workflow_request(
        &req_with(RemoteAuthWorkflowOperation::Login, |r| {
            r.add_device = true;
            r.sign_in_only = true;
            r.root_signing_key_fingerprint = Some("fp-root".to_owned());
            r.install_session = Some(true);
        }),
        None,
    )
    .unwrap();
    let AuthWorkflowSpec::Login {
        offer,
        install_session,
        ..
    } = login_offered
    else {
        panic!("expected Login");
    };
    assert!(offer.add_device && offer.sign_in_only);
    assert_eq!(offer.root_fingerprint.as_deref(), Some("fp-root"));
    assert!(offer.root_keys.is_none());
    assert_eq!(install_session, Some(true));
}

#[test]
fn typed_decoder_preserves_recovery_and_verified_pairing_handoff_fields() {
    let recovery = decode_remote_auth_workflow_request(
        &req_with(RemoteAuthWorkflowOperation::RecoverWithSeedPhrase, |r| {
            r.seed_phrase = Some("abandon ability able".to_owned());
            r.label = Some("Recovered Mac".to_owned());
            r.descriptor = Some(RemoteDeviceDescriptor {
                platform: RemoteDevicePlatform::Desktop.into(),
                os: Some("macOS 15".to_owned()),
            });
            r.remove_other_devices = true;
            r.expected_root_fingerprint = Some("fp-expected-root".to_owned());
            set_recovery_two_factor(r, "rec-tf-tok");
        }),
        None,
    )
    .unwrap();
    let AuthWorkflowSpec::RecoverWithSeedPhrase {
        seed_phrase,
        label,
        descriptor,
        remove_other_devices,
        two_factor,
        two_factor_device_token,
        expected_root_fingerprint,
        install_session,
    } = recovery
    else {
        panic!("expected RecoverWithSeedPhrase");
    };
    assert_eq!(seed_phrase.as_str(), "abandon ability able");
    assert_eq!(label.as_deref(), Some("Recovered Mac"));
    assert_eq!(
        descriptor,
        Some(UserDeviceDescriptor {
            platform: UserDevicePlatform::Desktop,
            os: Some("macOS 15".to_owned()),
        })
    );
    assert!(remove_other_devices);
    assert_eq!(
        expected_root_fingerprint.as_deref(),
        Some("fp-expected-root")
    );
    assert_eq!(two_factor.unwrap().code.as_str(), "654321");
    assert_eq!(
        two_factor_device_token.as_deref().map(String::as_str),
        Some("rec-tf-tok")
    );
    assert_eq!(install_session, Some(false));

    let pairing_id = "0123456789abcdef0123456789abcdef";
    let handoff_json = build_valid_pairing_handoff_json(pairing_id);
    let finish = decode_remote_auth_workflow_request(
        &req_with(RemoteAuthWorkflowOperation::FinishDevicePairing, |r| {
            r.pairing_id = Some(pairing_id.to_owned());
            r.pairing_session_handoff_json = Some(handoff_json);
            set_recovery_two_factor(r, "pair-tf-tok");
        }),
        None,
    )
    .unwrap();
    let AuthWorkflowSpec::FinishDevicePairing {
        pairing_id: decoded_pid,
        handoff,
        two_factor,
        two_factor_device_token,
        install_session,
    } = finish
    else {
        panic!("expected FinishDevicePairing");
    };
    assert_eq!(decoded_pid, pairing_id);
    let imported = handoff.expect("cryptographically verified handoff decoded");
    assert_eq!(imported.pairing_id, pairing_id);
    assert_eq!(
        imported.device_keys.device_id,
        "22222222-2222-4222-8222-222222222222"
    );
    assert!(matches!(
        imported.state,
        InitiatorPairingState::Approved(ref ap) if ap.user_id == "11111111-1111-4111-8111-111111111111"
    ));
    assert_eq!(two_factor.unwrap().method, TwoFactorMethod::RecoveryCode);
    assert_eq!(
        two_factor_device_token.as_deref().map(String::as_str),
        Some("pair-tf-tok")
    );
    assert_eq!(install_session, Some(false));
}

#[test]
fn typed_decoder_preserves_register_device_state_and_list_devices_fields() {
    let open = sample_open_root_identity();
    let reg = decode_remote_auth_workflow_request(
        &req_with(RemoteAuthWorkflowOperation::Register, |r| {
            r.root_signing_key_fingerprint = Some(open.signing_fingerprint().to_owned());
            r.accepted_legal_terms_version = Some("2026-06".to_owned());
            r.user_id = Some("u-reg".to_owned());
            r.root_container_id = Some("rc-1".to_owned());
            r.label = Some("Laptop".to_owned());
            r.descriptor = Some(RemoteDeviceDescriptor {
                platform: RemoteDevicePlatform::Cli.into(),
                os: None,
            });
            r.organization_profile_name = Some("Personal".to_owned());
            r.roster_profile_nickname = Some("Alice".to_owned());
            r.system_containers = vec![RemoteProvisionedSystemContainer {
                slot_namespace: "contacts".to_owned(),
                name: "Contacts".to_owned(),
                icon: Some("users".to_owned()),
            }];
        }),
        Some(&open),
    )
    .unwrap();
    let AuthWorkflowSpec::Register {
        root_keys,
        accepted_legal_terms_version,
        user_id,
        root_container_id,
        device_label,
        device_descriptor,
        organization_profile_name,
        roster_profile_nickname,
        system_containers,
    } = reg
    else {
        panic!("expected Register");
    };
    assert_eq!(root_keys.signing_public_key, vec![1; 4]);
    assert_eq!(*root_keys.signing_secret_key, vec![2; 4]);
    assert_eq!(root_keys.recovery_public_key, vec![3; 4]);
    assert_eq!(*root_keys.recovery_secret_key, vec![4; 4]);
    assert_eq!(accepted_legal_terms_version, "2026-06");
    assert_eq!(user_id.as_deref(), Some("u-reg"));
    assert_eq!(root_container_id.as_deref(), Some("rc-1"));
    assert_eq!(device_label.as_deref(), Some("Laptop"));
    assert_eq!(
        device_descriptor,
        Some(UserDeviceDescriptor {
            platform: UserDevicePlatform::Cli,
            os: None,
        })
    );
    assert_eq!(organization_profile_name.as_deref(), Some("Personal"));
    assert_eq!(roster_profile_nickname.as_deref(), Some("Alice"));
    assert_eq!(system_containers.len(), 1);
    assert_eq!(system_containers[0].slot_namespace, "contacts");
    assert_eq!(system_containers[0].icon.as_deref(), Some("users"));
}

#[test]
fn typed_decoder_preserves_device_list_and_approve_fields() {
    let open = sample_open_root_identity();
    let list = decode_remote_auth_workflow_request(
        &req_with(RemoteAuthWorkflowOperation::ListDevices, |r| {
            r.user_id = Some("u-list".to_owned());
            r.signing_public_key = Some(open.keys().signing_public_key.clone());
            r.recovery_public_key = Some(open.keys().recovery_public_key.clone());
            r.root_signing_key_fingerprint = Some(open.signing_fingerprint().to_owned());
            r.use_open_root_identity = true;
            r.current_device_id = Some("dev-cur".to_owned());
        }),
        Some(&open),
    )
    .unwrap();
    let AuthWorkflowSpec::ListDevices {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        unwrap_secret_key,
        current_device_id,
    } = list
    else {
        panic!("expected ListDevices");
    };
    assert_eq!(user_id, "u-list");
    assert_eq!(root_signing_public_key, open.keys().signing_public_key);
    assert_eq!(root_recovery_public_key, open.keys().recovery_public_key);
    assert_eq!(
        unwrap_secret_key.as_deref().map(Vec::as_slice),
        Some(open.keys().recovery_secret_key.as_slice())
    );
    assert_eq!(current_device_id.as_deref(), Some("dev-cur"));

    let approve_root = decode_remote_auth_workflow_request(
        &req_with(RemoteAuthWorkflowOperation::ApproveDevicePairing, |r| {
            r.pairing_id = Some("pair-root".to_owned());
            r.user_id = Some("u-1".to_owned());
            r.signing_public_key = Some(open.keys().signing_public_key.clone());
            r.recovery_public_key = Some(open.keys().recovery_public_key.clone());
            r.actor = Some(actor_with(RemoteDeviceActorKind::Root, |a| {
                a.root_signing_key_fingerprint = Some(open.signing_fingerprint().to_owned());
            }));
            r.label = Some("New Tablet".to_owned());
        }),
        Some(&open),
    )
    .unwrap();
    assert!(matches!(
        approve_root,
        AuthWorkflowSpec::ApproveDevicePairing {
            actor: OwnedDeviceActor::Root(_),
            label: Some(ref lbl),
            ..
        } if lbl == "New Tablet"
    ));

    let remove_with_org = decode_remote_auth_workflow_request(
        &req_with(RemoteAuthWorkflowOperation::RemoveDevice, |r| {
            r.user_id = Some("u-1".to_owned());
            r.signing_public_key = Some(vec![1; 4]);
            r.recovery_public_key = Some(vec![3; 4]);
            r.target_device_id = Some("d-1".to_owned());
            r.organization_id = Some("org-personal".to_owned());
            r.actor = Some(actor_with(RemoteDeviceActorKind::EnrolledDevice, |_| {}));
        }),
        None,
    )
    .unwrap();
    assert!(matches!(
        remove_with_org,
        AuthWorkflowSpec::RemoveDevice {
            organization_id: Some(ref org_id),
            ..
        } if org_id == "org-personal"
    ));
}

#[test]
fn typed_decoder_rejects_missing_actors_root_keys_login_keys_and_unspecified_enums() {
    let remove_req = |f: fn(&mut RemoteAuthWorkflowRequest)| {
        req_with(RemoteAuthWorkflowOperation::RemoveDevice, |r| {
            r.user_id = Some("u-1".to_owned());
            r.signing_public_key = Some(vec![1; 4]);
            r.recovery_public_key = Some(vec![3; 4]);
            r.target_device_id = Some("d-1".to_owned());
            f(r);
        })
    };
    let invalid_cases: Vec<RemoteAuthWorkflowRequest> = vec![
        // Missing actor on device management & pairing approval
        req_with(RemoteAuthWorkflowOperation::RenameDevice, |r| {
            r.user_id = Some("u-1".to_owned());
            r.signing_public_key = Some(vec![1; 4]);
            r.recovery_public_key = Some(vec![3; 4]);
            r.target_device_id = Some("d-1".to_owned());
        }),
        req_with(RemoteAuthWorkflowOperation::ApproveDevicePairing, |r| {
            r.pairing_id = Some("p-1".to_owned());
            r.user_id = Some("u-1".to_owned());
            r.signing_public_key = Some(vec![1; 4]);
            r.recovery_public_key = Some(vec![3; 4]);
        }),
        // REMOTE_DEVICE_ACTOR_KIND_UNSPECIFIED (0), root actor missing root_signing_key_fingerprint, empty org_id
        remove_req(|r| r.actor = Some(actor_with(RemoteDeviceActorKind::Unspecified, |_| {}))),
        remove_req(|r| r.actor = Some(actor_with(RemoteDeviceActorKind::Root, |_| {}))),
        remove_req(|r| {
            r.organization_id = Some(String::new());
            r.actor = Some(actor_with(RemoteDeviceActorKind::EnrolledDevice, |_| {}));
        }),
        // Missing root_signing_key_fingerprint or open identity on Register
        req_with(RemoteAuthWorkflowOperation::Register, |r| {
            r.accepted_legal_terms_version = Some("2026-01".to_owned());
        }),
        req_with(RemoteAuthWorkflowOperation::Register, |r| {
            r.root_signing_key_fingerprint =
                Some(sample_open_root_identity().signing_fingerprint().to_owned());
            r.accepted_legal_terms_version = Some("2026-01".to_owned());
        }),
        // Missing open root identity when login requests it
        req_with(RemoteAuthWorkflowOperation::Login, |r| {
            r.root_signing_key_fingerprint =
                Some(sample_open_root_identity().signing_fingerprint().to_owned());
            r.use_open_root_identity = true;
        }),
        // two_factor_method = 0 on disable and regenerate
        req_with(RemoteAuthWorkflowOperation::TwoFactorDisable, |r| {
            r.two_factor_code = Some("123456".to_owned());
            r.two_factor_method = RemoteTwoFactorMethod::Unspecified.into();
        }),
        req_with(
            RemoteAuthWorkflowOperation::TwoFactorRegenerateRecoveryCodes,
            |r| {
                r.two_factor_code = Some("REC-1".to_owned());
                r.two_factor_method = RemoteTwoFactorMethod::Unspecified.into();
            },
        ),
        // two_factor.method = 0 on Login
        req_with(RemoteAuthWorkflowOperation::Login, |r| {
            r.two_factor = Some(RemoteTwoFactorInput {
                code: "123456".to_owned(),
                method: RemoteTwoFactorMethod::Unspecified.into(),
                remember_device: false,
                single_use_device_token: false,
            });
        }),
    ];

    for bad in invalid_cases {
        assert_eq!(
            decode_remote_auth_workflow_request(&bad, None)
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument
        );
    }
}
