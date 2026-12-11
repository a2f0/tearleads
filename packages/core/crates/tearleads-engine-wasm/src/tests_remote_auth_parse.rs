#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{Value, json};
use tearleads_engine::auth::device_keys::{UserDeviceDescriptor, UserDevicePlatform};
use tearleads_engine::auth::device_management::DeviceFieldUpdate;

use crate::commands_remote_auth::{AuthWorkflowSpec, parse_auth_workflow_spec};

fn params(operation: &str, extra: &Value) -> Value {
    let mut params = json!({
        "operation": operation,
        "userId": "11111111-1111-4111-8111-111111111111",
        "rootSigningPublicKeyBase64": "AAAA",
        "rootRecoveryPublicKeyBase64": "AAAA",
        "actor": {
            "kind": "device",
            "deviceId": "22222222-2222-4222-8222-222222222222",
            "signingSecretKeyBase64": "AAAA",
            "encapsulationSecretKeyBase64": "AAAA",
        },
        "targetDeviceId": "33333333-3333-4333-8333-333333333333",
    });
    for (key, value) in extra.as_object().unwrap() {
        params[key] = value.clone();
    }
    params
}

fn parsed_update(operation: &str, extra: &Value) -> (&'static str, DeviceFieldUpdate) {
    match parse_auth_workflow_spec(&params(operation, extra)).unwrap() {
        spec @ AuthWorkflowSpec::UpdateDeviceField { .. } => {
            let name = spec.operation_name();
            let AuthWorkflowSpec::UpdateDeviceField { update, .. } = spec else {
                unreachable!()
            };
            (name, update)
        }
        other => panic!("expected a device field update, got {other:?}"),
    }
}

#[test]
fn a_device_field_update_keeps_its_operation_name_and_value() {
    assert_eq!(
        parsed_update("renameDevice", &json!({ "newLabel": "Work Phone" })),
        (
            "renameDevice",
            DeviceFieldUpdate::Label(Some("Work Phone".to_owned()))
        )
    );
    assert_eq!(
        parsed_update(
            "updateDeviceDescriptor",
            &json!({ "descriptor": { "platform": "ios", "os": "iPadOS 19" } })
        ),
        (
            "updateDeviceDescriptor",
            DeviceFieldUpdate::Descriptor(Some(UserDeviceDescriptor {
                platform: UserDevicePlatform::Ios,
                os: Some("iPadOS 19".to_owned()),
            }))
        )
    );
    assert_eq!(
        parsed_update("updateDeviceDescriptor", &json!({ "descriptor": null })),
        (
            "updateDeviceDescriptor",
            DeviceFieldUpdate::Descriptor(None)
        )
    );
}

#[test]
fn a_descriptor_update_names_its_descriptor_and_a_known_platform() {
    let refusal = |extra: Value| {
        parse_auth_workflow_spec(&params("updateDeviceDescriptor", &extra))
            .map(|_| ())
            .unwrap_err()
    };
    // A dropped field must not read as "clear".
    assert_eq!(
        refusal(json!({})),
        ("invalid_params", "missing 'descriptor'".to_owned())
    );
    assert_eq!(
        refusal(json!({ "descriptor": { "platform": "tv" } })).0,
        "invalid_params"
    );
}
