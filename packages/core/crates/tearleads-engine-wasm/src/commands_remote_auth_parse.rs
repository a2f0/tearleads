//! Parameter types and parsers for `remoteAuthWorkflow` (secrets zeroized on drop).

use std::fmt;

use serde_json::Value;
use tearleads_engine::auth::device_enrollment::RootKeyMaterial;
use tearleads_engine::auth::device_keys::{UserDeviceDescriptor, UserDevicePlatform};
use tearleads_engine::auth::device_management::{DeviceFieldUpdate, DeviceMutationActor};
use tearleads_engine::auth::device_pairing::InitiatorPairingSession;
use tearleads_engine::auth::register::ProvisionedSystemContainerSpec;
use tearleads_engine::auth::two_factor::TwoFactorMethod;
use zeroize::Zeroizing;

use crate::commands::{opt_bool, opt_str, req_str};
use crate::remote_tape::{req_b64_bytes, req_b64_secret};

/// Owned signing/unwrap actor for device-chain mutations (secrets zeroized on drop).
pub(crate) enum OwnedDeviceActor {
    Root(RootKeyMaterial),
    Device {
        device_id: String,
        signing_secret_key: Zeroizing<Vec<u8>>,
        encapsulation_secret_key: Zeroizing<Vec<u8>>,
    },
    EnrolledDevice,
}

impl OwnedDeviceActor {
    pub(crate) fn borrow(&self) -> Option<DeviceMutationActor<'_>> {
        match self {
            Self::Root(root) => Some(DeviceMutationActor::Root(root)),
            Self::Device {
                device_id,
                signing_secret_key,
                encapsulation_secret_key,
            } => Some(DeviceMutationActor::Device {
                device_id,
                signing_secret_key,
                encapsulation_secret_key,
            }),
            Self::EnrolledDevice => None,
        }
    }
}

/// Owned 2FA credential supplied to `login`, `finishDevicePairing`, or `recoverWithSeedPhrase`.
pub(crate) struct OwnedTwoFactorInput {
    pub(crate) code: Zeroizing<String>,
    pub(crate) method: TwoFactorMethod,
    pub(crate) remember_device: bool,
    pub(crate) single_use_device_token: bool,
}

/// Parsed `remoteAuthWorkflow` operation specification (secrets zeroized on drop).
pub(crate) enum AuthWorkflowSpec {
    Login {
        user_id: Option<String>,
        root_signing_key_fingerprint: Option<String>,
        use_enrolled_device_key: bool,
        signing_public_key: Option<Vec<u8>>,
        signing_secret_key: Option<Zeroizing<Vec<u8>>>,
        challenge_hex: Option<String>,
        two_factor: Option<OwnedTwoFactorInput>,
        two_factor_device_token: Option<Zeroizing<String>>,
        install_session: Option<bool>,
    },
    Logout,
    StartDevicePairing {
        descriptor: Option<UserDeviceDescriptor>,
    },
    PollDevicePairingStatus {
        pairing_id: String,
    },
    CancelDevicePairing {
        pairing_id: String,
    },
    ExportPairingSession {
        pairing_id: String,
    },
    FinishDevicePairing {
        pairing_id: String,
        handoff: Option<Box<InitiatorPairingSession>>,
        two_factor: Option<OwnedTwoFactorInput>,
        two_factor_device_token: Option<Zeroizing<String>>,
        install_session: Option<bool>,
    },
    InspectDevicePairing {
        pairing_token: Zeroizing<String>,
    },
    ApproveDevicePairing {
        pairing_id: String,
        user_id: String,
        root_signing_public_key: Vec<u8>,
        root_recovery_public_key: Vec<u8>,
        actor: Option<OwnedDeviceActor>,
        label: Option<String>,
    },
    RecoverWithSeedPhrase {
        seed_phrase: Zeroizing<String>,
        label: Option<String>,
        descriptor: Option<UserDeviceDescriptor>,
        remove_other_devices: bool,
        two_factor: Option<OwnedTwoFactorInput>,
        two_factor_device_token: Option<Zeroizing<String>>,
        expected_root_fingerprint: Option<String>,
        install_session: Option<bool>,
    },
    Register {
        root_keys: RootKeyMaterial,
        accepted_legal_terms_version: String,
        user_id: Option<String>,
        root_container_id: Option<String>,
        device_label: Option<String>,
        device_descriptor: Option<UserDeviceDescriptor>,
        organization_profile_name: Option<String>,
        roster_profile_nickname: Option<String>,
        system_containers: Vec<ProvisionedSystemContainerSpec>,
    },
    DeviceStateRead {
        user_id: String,
        root_signing_public_key: Vec<u8>,
        root_recovery_public_key: Vec<u8>,
        self_pin_root: bool,
        use_cached_enrollment: bool,
    },
    EnrollDevice {
        user_id: String,
        root_keys: RootKeyMaterial,
        label: Option<String>,
        descriptor: Option<UserDeviceDescriptor>,
    },
    ListDevices {
        user_id: String,
        root_signing_public_key: Vec<u8>,
        root_recovery_public_key: Vec<u8>,
        unwrap_secret_key: Option<Zeroizing<Vec<u8>>>,
        current_device_id: Option<String>,
    },
    /// `renameDevice` (a label) or `updateDeviceDescriptor`.
    UpdateDeviceField {
        user_id: String,
        root_signing_public_key: Vec<u8>,
        root_recovery_public_key: Vec<u8>,
        actor: OwnedDeviceActor,
        target_device_id: String,
        update: DeviceFieldUpdate,
    },
    RemoveDevice {
        user_id: String,
        root_signing_public_key: Vec<u8>,
        root_recovery_public_key: Vec<u8>,
        actor: OwnedDeviceActor,
        target_device_id: String,
    },
    RotateDeviceKeyEpoch {
        user_id: String,
        root_signing_public_key: Vec<u8>,
        root_recovery_public_key: Vec<u8>,
        actor: OwnedDeviceActor,
    },
    TwoFactorStatus,
    TwoFactorSetup {
        root_signing_public_key: Vec<u8>,
        root_signing_secret_key: Zeroizing<Vec<u8>>,
    },
    TwoFactorEnable {
        root_signing_public_key: Vec<u8>,
        root_signing_secret_key: Zeroizing<Vec<u8>>,
        setup_challenge: String,
        totp_code: Zeroizing<String>,
        remember_device: bool,
    },
    TwoFactorDisable {
        code: Zeroizing<String>,
        method: TwoFactorMethod,
    },
    TwoFactorRegenerateRecoveryCodes {
        code: Zeroizing<String>,
        method: TwoFactorMethod,
    },
    ListSessions,
    RevokeSession {
        session_id: String,
    },
}

impl AuthWorkflowSpec {
    pub(crate) const fn uses_pairing_sessions(&self) -> bool {
        matches!(
            self,
            Self::StartDevicePairing { .. }
                | Self::PollDevicePairingStatus { .. }
                | Self::CancelDevicePairing { .. }
                | Self::ExportPairingSession { .. }
                | Self::FinishDevicePairing { .. }
                | Self::InspectDevicePairing { .. }
                | Self::ApproveDevicePairing { .. }
        )
    }

    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::Login { .. } => "login",
            Self::Logout => "logout",
            Self::StartDevicePairing { .. } => "startDevicePairing",
            Self::PollDevicePairingStatus { .. } => "pollDevicePairingStatus",
            Self::CancelDevicePairing { .. } => "cancelDevicePairing",
            Self::ExportPairingSession { .. } => "exportPairingSession",
            Self::FinishDevicePairing { .. } => "finishDevicePairing",
            Self::InspectDevicePairing { .. } => "inspectDevicePairing",
            Self::ApproveDevicePairing { .. } => "approveDevicePairing",
            Self::RecoverWithSeedPhrase { .. } => "recoverWithSeedPhrase",
            Self::Register { .. } => "register",
            Self::DeviceStateRead { .. } => "deviceStateRead",
            Self::EnrollDevice { .. } => "enrollDevice",
            Self::ListDevices { .. } => "listDevices",
            Self::UpdateDeviceField {
                update: DeviceFieldUpdate::Label(_),
                ..
            } => "renameDevice",
            Self::UpdateDeviceField {
                update: DeviceFieldUpdate::Descriptor(_),
                ..
            } => "updateDeviceDescriptor",
            Self::RemoveDevice { .. } => "removeDevice",
            Self::RotateDeviceKeyEpoch { .. } => "rotateDeviceKeyEpoch",
            Self::TwoFactorStatus => "twoFactorStatus",
            Self::TwoFactorSetup { .. } => "twoFactorSetup",
            Self::TwoFactorEnable { .. } => "twoFactorEnable",
            Self::TwoFactorDisable { .. } => "twoFactorDisable",
            Self::TwoFactorRegenerateRecoveryCodes { .. } => "twoFactorRegenerateRecoveryCodes",
            Self::ListSessions => "listSessions",
            Self::RevokeSession { .. } => "revokeSession",
        }
    }

    pub(crate) const fn requires_session(&self) -> bool {
        !matches!(
            self,
            Self::Register { .. }
                | Self::Login { .. }
                | Self::StartDevicePairing { .. }
                | Self::PollDevicePairingStatus { .. }
                | Self::CancelDevicePairing { .. }
                | Self::ExportPairingSession { .. }
                | Self::FinishDevicePairing { .. }
                | Self::RecoverWithSeedPhrase { .. }
        )
    }
}

impl fmt::Debug for AuthWorkflowSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthWorkflowSpec")
            .field("operation", &self.operation_name())
            .finish()
    }
}

fn parse_root_keys(params: &Value) -> Result<RootKeyMaterial, (&'static str, String)> {
    let obj = params.get("rootKeys").unwrap_or(params);
    Ok(RootKeyMaterial {
        signing_public_key: req_b64_bytes(obj, "signingPublicKeyBase64")?,
        signing_secret_key: req_b64_secret(obj, "signingSecretKeyBase64")?,
        recovery_public_key: req_b64_bytes(obj, "recoveryPublicKeyBase64")?,
        recovery_secret_key: req_b64_secret(obj, "recoverySecretKeyBase64")?,
    })
}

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

pub(crate) fn parse_device_actor(
    params: &Value,
) -> Result<OwnedDeviceActor, (&'static str, String)> {
    let actor = params
        .get("actor")
        .ok_or_else(|| crate::cmd_errors::err_msg("invalid_params", "missing 'actor' object"))?;
    match req_str(actor, "kind")? {
        "root" => Ok(OwnedDeviceActor::Root(parse_root_keys(actor)?)),
        "device" => Ok(OwnedDeviceActor::Device {
            device_id: req_str(actor, "deviceId")?.to_owned(),
            signing_secret_key: req_b64_secret(actor, "signingSecretKeyBase64")?,
            encapsulation_secret_key: req_b64_secret(actor, "encapsulationSecretKeyBase64")?,
        }),
        "enrolledDevice" => Ok(OwnedDeviceActor::EnrolledDevice),
        other => Err(("invalid_params", format!("unknown actor kind '{other}'"))),
    }
}

fn parse_device_field_update(
    params: &Value,
    update: DeviceFieldUpdate,
) -> Result<AuthWorkflowSpec, (&'static str, String)> {
    Ok(AuthWorkflowSpec::UpdateDeviceField {
        user_id: req_str(params, "userId")?.to_owned(),
        root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
        root_recovery_public_key: req_b64_bytes(params, "rootRecoveryPublicKeyBase64")?,
        actor: parse_device_actor(params)?,
        target_device_id: req_str(params, "targetDeviceId")?.to_owned(),
        update,
    })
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

pub(crate) fn parse_system_containers(
    params: &Value,
) -> Result<Vec<ProvisionedSystemContainerSpec>, (&'static str, String)> {
    let Some(raw) = params.get("systemContainers") else {
        return Ok(Vec::new());
    };
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let arr = raw.as_array().ok_or_else(|| {
        (
            "invalid_params",
            "'systemContainers' must be an array".to_owned(),
        )
    })?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        out.push(ProvisionedSystemContainerSpec {
            slot_namespace: req_str(item, "slotNamespace")?.to_owned(),
            name: req_str(item, "name")?.to_owned(),
            icon: opt_str(item, "icon")?.map(str::to_owned),
        });
    }
    Ok(out)
}

/// Parses and validates `remoteAuthWorkflow` command parameters.
#[inline(never)]
pub(crate) fn parse_auth_workflow_spec(
    params: &Value,
) -> Result<AuthWorkflowSpec, (&'static str, String)> {
    match req_str(params, "operation")? {
        "login" => crate::commands_remote_auth_login::parse_login_spec(params),
        "logout" => Ok(AuthWorkflowSpec::Logout),
        op @ ("startDevicePairing"
        | "pollDevicePairingStatus"
        | "cancelDevicePairing"
        | "exportPairingSession"
        | "finishDevicePairing"
        | "inspectDevicePairing"
        | "approveDevicePairing") => {
            crate::commands_remote_auth_pairing::parse_pairing_spec(op, params)
        }
        "recoverWithSeedPhrase" => {
            crate::commands_remote_auth_login::parse_recover_seed_phrase_spec(params)
        }
        "register" => Ok(AuthWorkflowSpec::Register {
            root_keys: parse_root_keys(params)?,
            accepted_legal_terms_version: req_str(params, "acceptedLegalTermsVersion")?.to_owned(),
            user_id: opt_str(params, "userId")?.map(str::to_owned),
            root_container_id: opt_str(params, "rootContainerId")?.map(str::to_owned),
            device_label: opt_str(params, "deviceLabel")?.map(str::to_owned),
            device_descriptor: parse_descriptor(params, "deviceDescriptor")?,
            organization_profile_name: opt_str(params, "organizationProfileName")?
                .map(str::to_owned),
            roster_profile_nickname: opt_str(params, "rosterProfileNickname")?.map(str::to_owned),
            system_containers: parse_system_containers(params)?,
        }),
        "deviceStateRead" => Ok(AuthWorkflowSpec::DeviceStateRead {
            user_id: req_str(params, "userId")?.to_owned(),
            root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
            root_recovery_public_key: req_b64_bytes(params, "rootRecoveryPublicKeyBase64")?,
            self_pin_root: opt_bool(params, "selfPinRoot", false)?,
            use_cached_enrollment: opt_bool(params, "useCachedEnrollment", false)?,
        }),
        "enrollDevice" => Ok(AuthWorkflowSpec::EnrollDevice {
            user_id: req_str(params, "userId")?.to_owned(),
            root_keys: parse_root_keys(params)?,
            label: opt_str(params, "label")?.map(str::to_owned),
            descriptor: parse_descriptor(params, "descriptor")?,
        }),
        "listDevices" => Ok(AuthWorkflowSpec::ListDevices {
            user_id: req_str(params, "userId")?.to_owned(),
            root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
            root_recovery_public_key: req_b64_bytes(params, "rootRecoveryPublicKeyBase64")?,
            unwrap_secret_key: params
                .get("unwrapSecretKeyBase64")
                .filter(|v| !v.is_null())
                .map(|_| req_b64_secret(params, "unwrapSecretKeyBase64"))
                .transpose()?,
            current_device_id: opt_str(params, "currentDeviceId")?.map(str::to_owned),
        }),
        "renameDevice" => parse_device_field_update(
            params,
            DeviceFieldUpdate::Label(opt_str(params, "newLabel")?.map(str::to_owned)),
        ),
        "updateDeviceDescriptor" => {
            // Present and null clears; absent is refused, so a dropped field never clears.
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
        "removeDevice" => Ok(AuthWorkflowSpec::RemoveDevice {
            user_id: req_str(params, "userId")?.to_owned(),
            root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
            root_recovery_public_key: req_b64_bytes(params, "rootRecoveryPublicKeyBase64")?,
            actor: parse_device_actor(params)?,
            target_device_id: req_str(params, "targetDeviceId")?.to_owned(),
        }),
        "rotateDeviceKeyEpoch" => Ok(AuthWorkflowSpec::RotateDeviceKeyEpoch {
            user_id: req_str(params, "userId")?.to_owned(),
            root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
            root_recovery_public_key: req_b64_bytes(params, "rootRecoveryPublicKeyBase64")?,
            actor: parse_device_actor(params)?,
        }),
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
        "twoFactorEnable" => Ok(AuthWorkflowSpec::TwoFactorEnable {
            root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
            root_signing_secret_key: req_b64_secret(params, "rootSigningSecretKeyBase64")?,
            setup_challenge: req_str(params, "setupChallenge")?.to_owned(),
            totp_code: Zeroizing::new(req_str(params, "totpCode")?.to_owned()),
            remember_device: opt_bool(params, "rememberDevice", false)?,
        }),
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
