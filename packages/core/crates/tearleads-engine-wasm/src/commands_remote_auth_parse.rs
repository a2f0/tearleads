//! Parameter types and parsers for `remoteAuthWorkflow` (secrets zeroized on drop).

use std::fmt;

#[cfg(test)]
use serde_json::Value;
use tearleads_engine::auth::device_enrollment::RootKeyMaterial;
use tearleads_engine::auth::device_keys::UserDeviceDescriptor;
use tearleads_engine::auth::device_management::{DeviceFieldUpdate, DeviceMutationActor};
use tearleads_engine::auth::device_pairing::InitiatorPairingSession;
use tearleads_engine::auth::register::ProvisionedSystemContainerSpec;
use tearleads_engine::auth::two_factor::TwoFactorMethod;
use zeroize::Zeroizing;

#[cfg(test)]
use crate::commands::{opt_str, req_str};
#[cfg(test)]
pub(crate) use crate::commands_remote_auth_parse_json::{
    parse_auth_workflow_spec, parse_descriptor,
};
#[cfg(test)]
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

#[cfg(test)]
pub(crate) fn parse_root_keys(params: &Value) -> Result<RootKeyMaterial, (&'static str, String)> {
    let obj = params.get("rootKeys").unwrap_or(params);
    Ok(RootKeyMaterial {
        signing_public_key: req_b64_bytes(obj, "signingPublicKeyBase64")?,
        signing_secret_key: req_b64_secret(obj, "signingSecretKeyBase64")?,
        recovery_public_key: req_b64_bytes(obj, "recoveryPublicKeyBase64")?,
        recovery_secret_key: req_b64_secret(obj, "recoverySecretKeyBase64")?,
    })
}

#[cfg(test)]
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

#[cfg(test)]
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
