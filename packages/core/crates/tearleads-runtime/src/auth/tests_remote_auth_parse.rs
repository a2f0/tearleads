#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{Value, json};
use tearleads_engine::auth::device_keys::{UserDeviceDescriptor, UserDevicePlatform};
use tearleads_engine::auth::device_management::{DeviceFieldUpdate, UpdateUserDeviceFieldOutcome};
use tearleads_proto::engine::v1::{
    RemoteAuthWorkflowOperation, RemoteAuthWorkflowRequest, RemoteDeviceActor,
    RemoteDeviceActorKind, RemoteDeviceDescriptor, RemoteDevicePlatform,
    RemoteProvisionedSystemContainer, RemoteTwoFactorInput, RemoteTwoFactorMethod,
};
use tearleads_proto::v1::ErrorCode;

use crate::auth::commands_remote_auth::AuthWorkflowSpec;
use crate::auth::commands_remote_auth_devices::field_update_json;
use crate::auth::commands_remote_auth_parse::OwnedDeviceActor;
use crate::auth::proto_identity::InstalledRootIdentity;
use crate::auth::proto_remote_auth::decode_remote_auth_workflow_request;

pub(crate) fn req_with(
    op: RemoteAuthWorkflowOperation,
    build: impl FnOnce(&mut RemoteAuthWorkflowRequest),
) -> RemoteAuthWorkflowRequest {
    let mut r = RemoteAuthWorkflowRequest::default();
    r.operation = op.into();
    build(&mut r);
    r
}

pub(crate) fn actor_with(
    kind: RemoteDeviceActorKind,
    build: impl FnOnce(&mut RemoteDeviceActor),
) -> RemoteDeviceActor {
    let mut a = RemoteDeviceActor::default();
    a.kind = kind.into();
    build(&mut a);
    a
}

fn base_device_update_req(op: RemoteAuthWorkflowOperation) -> RemoteAuthWorkflowRequest {
    req_with(op, |r| {
        r.user_id = Some("11111111-1111-4111-8111-111111111111".to_owned());
        r.signing_public_key = Some(vec![0, 0, 0]);
        r.recovery_public_key = Some(vec![0, 0, 0]);
        r.actor = Some(actor_with(RemoteDeviceActorKind::Device, |a| {
            a.device_id = Some("22222222-2222-4222-8222-222222222222".to_owned());
            a.signing_secret_key = Some(vec![0, 0, 0]);
            a.encapsulation_secret_key = Some(vec![0, 0, 0]);
        }));
        r.target_device_id = Some("33333333-3333-4333-8333-333333333333".to_owned());
    })
}

fn parsed_update(req: &RemoteAuthWorkflowRequest) -> (&'static str, DeviceFieldUpdate) {
    match decode_remote_auth_workflow_request(req, None).unwrap() {
        spec @ AuthWorkflowSpec::UpdateDeviceField(_) => {
            let name = spec.operation_name();
            let AuthWorkflowSpec::UpdateDeviceField(field) = spec else {
                unreachable!()
            };
            (name, field.update)
        }
        other => panic!("expected a device field update, got {other:?}"),
    }
}

#[test]
fn a_device_field_update_keeps_its_operation_name_and_value() {
    let mut rename_req = base_device_update_req(RemoteAuthWorkflowOperation::RenameDevice);
    rename_req.label = Some("Work Phone".to_owned());
    assert_eq!(
        parsed_update(&rename_req),
        (
            "renameDevice",
            DeviceFieldUpdate::Label(Some("Work Phone".to_owned()))
        )
    );

    let mut set_desc = base_device_update_req(RemoteAuthWorkflowOperation::UpdateDeviceDescriptor);
    set_desc.descriptor = Some(RemoteDeviceDescriptor {
        platform: RemoteDevicePlatform::Ios.into(),
        os: Some("iPadOS 19".to_owned()),
    });
    assert_eq!(
        parsed_update(&set_desc),
        (
            "updateDeviceDescriptor",
            DeviceFieldUpdate::Descriptor(Some(UserDeviceDescriptor {
                platform: UserDevicePlatform::Ios,
                os: Some("iPadOS 19".to_owned()),
            }))
        )
    );

    let mut clear_desc =
        base_device_update_req(RemoteAuthWorkflowOperation::UpdateDeviceDescriptor);
    clear_desc.clear_descriptor = true;
    assert_eq!(
        parsed_update(&clear_desc),
        (
            "updateDeviceDescriptor",
            DeviceFieldUpdate::Descriptor(None)
        )
    );
}

#[test]
fn a_descriptor_update_names_its_descriptor_and_a_known_platform() {
    let missing = base_device_update_req(RemoteAuthWorkflowOperation::UpdateDeviceDescriptor);
    let err = decode_remote_auth_workflow_request(&missing, None).unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidArgument);
    assert!(err.message.contains("missing 'descriptor'"));

    let mut conflict = base_device_update_req(RemoteAuthWorkflowOperation::UpdateDeviceDescriptor);
    conflict.clear_descriptor = true;
    conflict.descriptor = Some(RemoteDeviceDescriptor {
        platform: RemoteDevicePlatform::Web.into(),
        os: None,
    });
    assert_eq!(
        decode_remote_auth_workflow_request(&conflict, None)
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );

    let mut bad_plat = base_device_update_req(RemoteAuthWorkflowOperation::UpdateDeviceDescriptor);
    bad_plat.descriptor = Some(RemoteDeviceDescriptor {
        platform: 99,
        os: None,
    });
    assert_eq!(
        decode_remote_auth_workflow_request(&bad_plat, None)
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
}

#[test]
fn a_device_field_update_answers_with_the_field_it_wrote() {
    let answer = |update| {
        field_update_json(UpdateUserDeviceFieldOutcome {
            device_id: "d-2".to_owned(),
            update,
            version: 7,
            state_hash: "ab".repeat(32),
        })
    };
    let base = |field: &str, value: Value| {
        let mut expected = json!({ "deviceId": "d-2", "version": 7, "stateHash": "ab".repeat(32) });
        expected
            .as_object_mut()
            .unwrap()
            .insert(field.to_owned(), value);
        expected
    };
    assert_eq!(
        answer(DeviceFieldUpdate::Label(Some("Work Phone".to_owned()))),
        base("label", json!("Work Phone"))
    );
    assert_eq!(
        answer(DeviceFieldUpdate::Label(None)),
        base("label", Value::Null)
    );
    assert_eq!(
        answer(DeviceFieldUpdate::Descriptor(Some(UserDeviceDescriptor {
            platform: UserDevicePlatform::Desktop,
            os: None,
        }))),
        base("descriptor", json!({ "platform": "desktop", "os": null }))
    );
    assert_eq!(
        answer(DeviceFieldUpdate::Descriptor(None)),
        base("descriptor", Value::Null)
    );
}

pub(crate) fn sample_open_root_identity() -> InstalledRootIdentity {
    InstalledRootIdentity::new(tearleads_engine::auth::device_enrollment::RootKeyMaterial {
        signing_public_key: vec![1; 4],
        signing_secret_key: zeroize::Zeroizing::new(vec![2; 4]),
        recovery_public_key: vec![3; 4],
        recovery_secret_key: zeroize::Zeroizing::new(vec![4; 4]),
    })
}

fn auth_cases_login_pairing() -> Vec<(&'static str, bool, RemoteAuthWorkflowRequest)> {
    let tf = || RemoteTwoFactorInput {
        code: "123456".to_owned(),
        method: RemoteTwoFactorMethod::Totp.into(),
        remember_device: true,
        single_use_device_token: false,
    };
    let pairing_id_req = |op| {
        req_with(op, |r| {
            r.pairing_id = Some("pair-1".to_owned());
        })
    };
    vec![
        (
            "login",
            false,
            req_with(RemoteAuthWorkflowOperation::Login, |r| {
                r.signing_public_key = Some(vec![1; 4]);
                r.two_factor = Some(tf());
                r.install_session = Some(false);
            }),
        ),
        (
            "logout",
            true,
            req_with(RemoteAuthWorkflowOperation::Logout, |_| {}),
        ),
        (
            "startDevicePairing",
            false,
            req_with(RemoteAuthWorkflowOperation::StartDevicePairing, |r| {
                r.descriptor = Some(RemoteDeviceDescriptor {
                    platform: RemoteDevicePlatform::Web.into(),
                    os: Some("macOS".to_owned()),
                });
            }),
        ),
        (
            "pollDevicePairingStatus",
            false,
            pairing_id_req(RemoteAuthWorkflowOperation::PollDevicePairingStatus),
        ),
        (
            "cancelDevicePairing",
            false,
            pairing_id_req(RemoteAuthWorkflowOperation::CancelDevicePairing),
        ),
        (
            "exportPairingSession",
            false,
            pairing_id_req(RemoteAuthWorkflowOperation::ExportPairingSession),
        ),
        (
            "finishDevicePairing",
            false,
            req_with(RemoteAuthWorkflowOperation::FinishDevicePairing, |r| {
                r.pairing_id = Some("pair-1".to_owned());
                r.two_factor = Some(tf());
            }),
        ),
        (
            "inspectDevicePairing",
            true,
            req_with(RemoteAuthWorkflowOperation::InspectDevicePairing, |r| {
                r.pairing_token = Some("tok-pair".to_owned());
            }),
        ),
        (
            "approveDevicePairing",
            true,
            req_with(RemoteAuthWorkflowOperation::ApproveDevicePairing, |r| {
                r.pairing_id = Some("pair-1".to_owned());
                r.user_id = Some("u-1".to_owned());
                r.signing_public_key = Some(vec![1; 4]);
                r.recovery_public_key = Some(vec![3; 4]);
                r.actor = Some(actor_with(RemoteDeviceActorKind::EnrolledDevice, |_| {}));
            }),
        ),
    ]
}

fn auth_cases_recovery_register_and_devices() -> Vec<(&'static str, bool, RemoteAuthWorkflowRequest)>
{
    let mut clear_desc =
        base_device_update_req(RemoteAuthWorkflowOperation::UpdateDeviceDescriptor);
    clear_desc.clear_descriptor = true;
    vec![
        (
            "recoverWithSeedPhrase",
            false,
            req_with(RemoteAuthWorkflowOperation::RecoverWithSeedPhrase, |r| {
                r.seed_phrase = Some("abandon ability able".to_owned());
                r.remove_other_devices = true;
            }),
        ),
        (
            "register",
            false,
            req_with(RemoteAuthWorkflowOperation::Register, |r| {
                r.root_signing_key_fingerprint =
                    Some(sample_open_root_identity().signing_fingerprint().to_owned());
                r.accepted_legal_terms_version = Some("2026-01".to_owned());
                r.system_containers = vec![RemoteProvisionedSystemContainer {
                    slot_namespace: "contacts".to_owned(),
                    name: "Contacts".to_owned(),
                    icon: Some("users".to_owned()),
                }];
            }),
        ),
        (
            "listDevices",
            true,
            req_with(RemoteAuthWorkflowOperation::ListDevices, |r| {
                r.user_id = Some("u-1".to_owned());
                r.signing_public_key = Some(vec![1; 4]);
                r.recovery_public_key = Some(vec![3; 4]);
                r.root_signing_key_fingerprint =
                    Some(sample_open_root_identity().signing_fingerprint().to_owned());
                r.use_open_root_identity = true;
            }),
        ),
        (
            "renameDevice",
            true,
            base_device_update_req(RemoteAuthWorkflowOperation::RenameDevice),
        ),
        ("updateDeviceDescriptor", true, clear_desc),
        (
            "removeDevice",
            true,
            base_device_update_req(RemoteAuthWorkflowOperation::RemoveDevice),
        ),
    ]
}

fn auth_cases_two_factor_and_sessions() -> Vec<(&'static str, bool, RemoteAuthWorkflowRequest)> {
    let open = sample_open_root_identity();
    vec![
        (
            "twoFactorStatus",
            true,
            req_with(RemoteAuthWorkflowOperation::TwoFactorStatus, |_| {}),
        ),
        (
            "twoFactorSetup",
            true,
            req_with(RemoteAuthWorkflowOperation::TwoFactorSetup, |r| {
                r.signing_public_key = Some(open.keys().signing_public_key.clone());
                r.root_signing_key_fingerprint = Some(open.signing_fingerprint().to_owned());
            }),
        ),
        (
            "twoFactorEnable",
            true,
            req_with(RemoteAuthWorkflowOperation::TwoFactorEnable, |r| {
                r.signing_public_key = Some(open.keys().signing_public_key.clone());
                r.root_signing_key_fingerprint = Some(open.signing_fingerprint().to_owned());
                r.setup_challenge = Some("ch-1".to_owned());
                r.two_factor_code = Some("123456".to_owned());
            }),
        ),
        (
            "twoFactorDisable",
            true,
            req_with(RemoteAuthWorkflowOperation::TwoFactorDisable, |r| {
                r.two_factor_code = Some("123456".to_owned());
                r.two_factor_method = RemoteTwoFactorMethod::Totp.into();
            }),
        ),
        (
            "twoFactorRegenerateRecoveryCodes",
            true,
            req_with(
                RemoteAuthWorkflowOperation::TwoFactorRegenerateRecoveryCodes,
                |r| {
                    r.two_factor_code = Some("REC-1".to_owned());
                    r.two_factor_method = RemoteTwoFactorMethod::RecoveryCode.into();
                },
            ),
        ),
        (
            "listSessions",
            true,
            req_with(RemoteAuthWorkflowOperation::ListSessions, |_| {}),
        ),
        (
            "revokeSession",
            true,
            req_with(RemoteAuthWorkflowOperation::RevokeSession, |r| {
                r.session_id = Some("sess-1".to_owned());
            }),
        ),
    ]
}

#[test]
fn typed_remote_auth_decoder_covers_all_22_operations_and_rejects_malformed_inputs() {
    let open = sample_open_root_identity();
    let mut cases = auth_cases_login_pairing();
    cases.extend(auth_cases_recovery_register_and_devices());
    cases.extend(auth_cases_two_factor_and_sessions());
    assert_eq!(cases.len(), 22);
    for (expected_op, expected_session, req) in cases {
        let spec = decode_remote_auth_workflow_request(&req, Some(&open)).unwrap();
        assert_eq!(spec.operation_name(), expected_op);
        let policy = spec.operation().policy();
        assert_eq!(policy.requires_session(), expected_session);
    }

    let approve_enrolled = decode_remote_auth_workflow_request(
        &req_with(RemoteAuthWorkflowOperation::ApproveDevicePairing, |r| {
            r.pairing_id = Some("pair-1".to_owned());
            r.user_id = Some("u-1".to_owned());
            r.signing_public_key = Some(vec![1; 4]);
            r.recovery_public_key = Some(vec![3; 4]);
            r.actor = Some(actor_with(RemoteDeviceActorKind::EnrolledDevice, |_| {}));
        }),
        None,
    )
    .unwrap();
    assert!(matches!(
        approve_enrolled,
        AuthWorkflowSpec::ApproveDevicePairing(ref approve)
            if matches!(approve.actor, OwnedDeviceActor::EnrolledDevice)
    ));

    let mut unknown_op = RemoteAuthWorkflowRequest::default();
    unknown_op.operation = 99;
    for bad in [
        RemoteAuthWorkflowRequest::default(),
        unknown_op,
        req_with(RemoteAuthWorkflowOperation::FinishDevicePairing, |r| {
            r.pairing_id = Some("pair-1".to_owned());
            r.pairing_session_handoff_json = Some("{not-json".to_owned());
        }),
        req_with(RemoteAuthWorkflowOperation::ListDevices, |r| {
            r.user_id = Some("u-1".to_owned());
            r.signing_public_key = Some(vec![1; 4]);
            r.recovery_public_key = Some(vec![3; 4]);
            r.use_open_root_identity = true;
        }),
    ] {
        assert_eq!(
            decode_remote_auth_workflow_request(&bad, None)
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument
        );
    }
}

#[test]
fn login_without_open_root_flag_omits_open_root_keys() {
    let open = sample_open_root_identity();
    for fp in [None, Some(open.signing_fingerprint().to_owned())] {
        let login = decode_remote_auth_workflow_request(
            &req_with(RemoteAuthWorkflowOperation::Login, |r| {
                r.user_id = Some("u-device-only".to_owned());
                r.root_signing_key_fingerprint = fp.clone();
            }),
            Some(&open),
        )
        .unwrap();
        let AuthWorkflowSpec::Login(login_spec) = login else {
            panic!("expected Login");
        };
        let offer = login_spec.offer;
        assert!(offer.root_keys.is_none());
        assert_eq!(offer.root_fingerprint, fp);
    }
    let missing_fp = decode_remote_auth_workflow_request(
        &req_with(RemoteAuthWorkflowOperation::Login, |r| {
            r.use_open_root_identity = true;
        }),
        Some(&open),
    )
    .expect_err("use_open_root_identity requires fingerprint");
    assert_eq!(missing_fp.code, ErrorCode::InvalidArgument);
}
