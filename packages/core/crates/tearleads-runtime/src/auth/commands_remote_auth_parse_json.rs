//! Test-only legacy JSON parser for `remoteAuthWorkflow` commands invoked by
//! internal JSON-harness executor tests (`tests_remote_auth_*.rs`,
//! `tests_remote_pairing_recovery.rs`, `tests_remote_claims.rs`,
//! `tests_session_renewal.rs`).
//!
//! Removal condition: delete this module and the `#[cfg(test)]` JSON helpers in
//! `commands_remote_auth_parse.rs` once those executor harnesses call
//! `EngineRemoteWorkflowService/RemoteAuthWorkflow` with typed
//! `RemoteAuthWorkflowRequest` messages directly.

use serde_json::Value;
use tearleads_engine::auth::device_keys::{UserDeviceDescriptor, UserDevicePlatform};
use tearleads_engine::auth::device_management::DeviceFieldUpdate;
use tearleads_engine::auth::two_factor::TwoFactorMethod;
use zeroize::Zeroizing;

use crate::auth::commands_remote_auth_parse::{
    AuthWorkflowSpec, parse_device_actor, parse_root_keys, parse_system_containers,
};
use crate::commands::{opt_bool, opt_str, req_str};
use crate::remote::remote_tape::{req_b64_bytes, req_b64_secret};

pub(crate) fn parse_descriptor(
    params: &Value,
    field: &str,
) -> Result<Option<UserDeviceDescriptor>, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(obj) => {
            let platform_str = req_str(obj, "platform")?;
            let platform = UserDevicePlatform::parse(platform_str).ok_or_else(|| {
                (
                    "invalid_params",
                    format!("unknown device platform '{platform_str}'"),
                )
            })?;
            Ok(Some(UserDeviceDescriptor {
                platform,
                os: opt_str(obj, "os")?.map(str::to_owned),
            }))
        }
    }
}

fn parse_device_field_update(
    params: &Value,
    update: DeviceFieldUpdate,
) -> Result<AuthWorkflowSpec, (&'static str, String)> {
    Ok(AuthWorkflowSpec::UpdateDeviceField(Box::new(
        crate::auth::commands_remote_auth_parse::UpdateDeviceFieldSpec {
            user_id: req_str(params, "userId")?.to_owned(),
            root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
            root_recovery_public_key: req_b64_bytes(params, "rootRecoveryPublicKeyBase64")?,
            actor: parse_device_actor(params)?,
            target_device_id: req_str(params, "targetDeviceId")?.to_owned(),
            update,
        },
    )))
}

fn parse_two_factor_method(params: &Value) -> Result<TwoFactorMethod, (&'static str, String)> {
    match req_str(params, "method")? {
        "totp" => Ok(TwoFactorMethod::Totp),
        "recovery_code" => Ok(TwoFactorMethod::RecoveryCode),
        other => Err((
            "invalid_params",
            format!("unknown two-factor method '{other}'"),
        )),
    }
}

/// Parses and validates legacy JSON `remoteAuthWorkflow` command parameters in tests.
#[inline(never)]
pub(crate) fn parse_auth_workflow_spec(
    params: &Value,
) -> Result<AuthWorkflowSpec, (&'static str, String)> {
    match req_str(params, "operation")? {
        "login" => crate::auth::commands_remote_auth_login::parse_login_spec(params),
        "logout" => Ok(AuthWorkflowSpec::Logout),
        op @ ("startDevicePairing"
        | "pollDevicePairingStatus"
        | "cancelDevicePairing"
        | "exportPairingSession"
        | "finishDevicePairing"
        | "inspectDevicePairing"
        | "approveDevicePairing") => {
            crate::auth::commands_remote_auth_pairing::parse_pairing_spec(op, params)
        }
        "recoverWithSeedPhrase" => {
            crate::auth::commands_remote_auth_login::parse_recover_seed_phrase_spec(params)
        }
        "register" => Ok(AuthWorkflowSpec::Register(Box::new(
            crate::auth::commands_remote_auth_parse::RegisterSpec {
                root_keys: parse_root_keys(params)?,
                accepted_legal_terms_version: req_str(params, "acceptedLegalTermsVersion")?
                    .to_owned(),
                user_id: opt_str(params, "userId")?.map(str::to_owned),
                root_container_id: opt_str(params, "rootContainerId")?.map(str::to_owned),
                device_label: opt_str(params, "deviceLabel")?.map(str::to_owned),
                device_descriptor: parse_descriptor(params, "deviceDescriptor")?,
                organization_profile_name: opt_str(params, "organizationProfileName")?
                    .map(str::to_owned),
                roster_profile_nickname: opt_str(params, "rosterProfileNickname")?
                    .map(str::to_owned),
                system_containers: parse_system_containers(params)?,
            },
        ))),
        "enrollDevice" => Ok(AuthWorkflowSpec::EnrollDevice(Box::new(
            crate::auth::commands_remote_auth_parse::EnrollDeviceSpec {
                user_id: req_str(params, "userId")?.to_owned(),
                root_keys: parse_root_keys(params)?,
                label: opt_str(params, "label")?.map(str::to_owned),
                descriptor: parse_descriptor(params, "descriptor")?,
                from_retry: false,
            },
        ))),
        "listDevices" => Ok(AuthWorkflowSpec::ListDevices(Box::new(
            crate::auth::commands_remote_auth_parse::ListDevicesSpec {
                user_id: req_str(params, "userId")?.to_owned(),
                root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
                root_recovery_public_key: req_b64_bytes(params, "rootRecoveryPublicKeyBase64")?,
                unwrap_secret_key: params
                    .get("unwrapSecretKeyBase64")
                    .filter(|v| !v.is_null())
                    .map(|_| req_b64_secret(params, "unwrapSecretKeyBase64"))
                    .transpose()?,
                current_device_id: opt_str(params, "currentDeviceId")?.map(str::to_owned),
            },
        ))),
        "renameDevice" => parse_device_field_update(
            params,
            DeviceFieldUpdate::Label(opt_str(params, "newLabel")?.map(str::to_owned)),
        ),
        "updateDeviceDescriptor" => {
            if params.get("descriptor").is_none() {
                return Err(crate::cmd_errors::err_msg(
                    "invalid_params",
                    "missing 'descriptor'",
                ));
            }
            parse_device_field_update(
                params,
                DeviceFieldUpdate::Descriptor(parse_descriptor(params, "descriptor")?),
            )
        }
        "removeDevice" => Ok(AuthWorkflowSpec::RemoveDevice(Box::new(
            crate::auth::commands_remote_auth_parse::RemoveDeviceSpec {
                user_id: req_str(params, "userId")?.to_owned(),
                root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
                root_recovery_public_key: req_b64_bytes(params, "rootRecoveryPublicKeyBase64")?,
                actor: parse_device_actor(params)?,
                target_device_id: req_str(params, "targetDeviceId")?.to_owned(),
                organization_id: opt_str(params, "organizationId")?.map(str::to_owned),
            },
        ))),
        op @ ("twoFactorStatus"
        | "twoFactorSetup"
        | "twoFactorEnable"
        | "twoFactorDisable"
        | "twoFactorRegenerateRecoveryCodes"
        | "listSessions"
        | "revokeSession") => parse_two_factor_or_session_spec(op, params),
        other => Err((
            "invalid_params",
            format!("unknown remoteAuthWorkflow operation '{other}'"),
        )),
    }
}

#[inline(never)]
fn parse_two_factor_or_session_spec(
    op: &str,
    params: &Value,
) -> Result<AuthWorkflowSpec, (&'static str, String)> {
    match op {
        "twoFactorStatus" => Ok(AuthWorkflowSpec::TwoFactorStatus),
        "twoFactorSetup" => Ok(AuthWorkflowSpec::TwoFactorSetup {
            root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
            root_signing_secret_key: req_b64_secret(params, "rootSigningSecretKeyBase64")?,
        }),
        "twoFactorEnable" => Ok(AuthWorkflowSpec::TwoFactorEnable(Box::new(
            crate::auth::commands_remote_auth_parse::TwoFactorEnableSpec {
                root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
                root_signing_secret_key: req_b64_secret(params, "rootSigningSecretKeyBase64")?,
                setup_challenge: req_str(params, "setupChallenge")?.to_owned(),
                totp_code: Zeroizing::new(req_str(params, "totpCode")?.to_owned()),
                remember_device: opt_bool(params, "rememberDevice", false)?,
            },
        ))),
        "twoFactorDisable" => Ok(AuthWorkflowSpec::TwoFactorDisable {
            code: Zeroizing::new(req_str(params, "code")?.to_owned()),
            method: parse_two_factor_method(params)?,
        }),
        "twoFactorRegenerateRecoveryCodes" => {
            Ok(AuthWorkflowSpec::TwoFactorRegenerateRecoveryCodes {
                code: Zeroizing::new(req_str(params, "code")?.to_owned()),
                method: parse_two_factor_method(params)?,
            })
        }
        "listSessions" => Ok(AuthWorkflowSpec::ListSessions),
        "revokeSession" => Ok(AuthWorkflowSpec::RevokeSession {
            session_id: req_str(params, "sessionId")?.to_owned(),
        }),
        other => Err((
            "invalid_params",
            format!("unknown remoteAuthWorkflow operation '{other}'"),
        )),
    }
}
