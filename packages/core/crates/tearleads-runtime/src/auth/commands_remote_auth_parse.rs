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
pub(crate) use crate::auth::commands_remote_auth_parse_json::{
    parse_auth_workflow_spec, parse_descriptor,
};
#[cfg(test)]
use crate::commands::{opt_str, req_str};
#[cfg(test)]
use crate::remote::remote_tape::{req_b64_bytes, req_b64_secret};

use crate::auth::commands_remote_auth_key::SignInOffer;

/// What the page offers to sign a change to the user's devices with (secrets
/// zeroized on drop). `DeviceChangeSigner` decides whether it is used.
#[derive(Clone)]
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
                root_key: None,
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

/// Boxed payload for [`AuthWorkflowSpec::Login`].
pub(crate) struct LoginSpec {
    pub(crate) offer: SignInOffer,
    pub(crate) challenge_hex: Option<String>,
    pub(crate) two_factor: Option<OwnedTwoFactorInput>,
    pub(crate) two_factor_device_token: Option<Zeroizing<String>>,
    pub(crate) install_session: Option<bool>,
}

/// Boxed payload for [`AuthWorkflowSpec::FinishDevicePairing`].
pub(crate) struct FinishDevicePairingSpec {
    pub(crate) pairing_id: String,
    pub(crate) handoff: Option<Box<InitiatorPairingSession>>,
    pub(crate) two_factor: Option<OwnedTwoFactorInput>,
    pub(crate) two_factor_device_token: Option<Zeroizing<String>>,
    pub(crate) install_session: Option<bool>,
}

/// Boxed payload for [`AuthWorkflowSpec::ApproveDevicePairing`].
pub(crate) struct ApproveDevicePairingSpec {
    pub(crate) pairing_id: String,
    pub(crate) user_id: String,
    pub(crate) root_signing_public_key: Vec<u8>,
    pub(crate) root_recovery_public_key: Vec<u8>,
    pub(crate) actor: OwnedDeviceActor,
    pub(crate) label: Option<String>,
}

/// Boxed payload for [`AuthWorkflowSpec::RecoverWithSeedPhrase`].
pub(crate) struct RecoverWithSeedPhraseSpec {
    pub(crate) seed_phrase: Zeroizing<String>,
    pub(crate) label: Option<String>,
    pub(crate) descriptor: Option<UserDeviceDescriptor>,
    pub(crate) remove_other_devices: bool,
    pub(crate) two_factor: Option<OwnedTwoFactorInput>,
    pub(crate) two_factor_device_token: Option<Zeroizing<String>>,
    pub(crate) expected_root_fingerprint: Option<String>,
    pub(crate) install_session: Option<bool>,
}

/// Boxed payload for [`AuthWorkflowSpec::Register`].
pub(crate) struct RegisterSpec {
    pub(crate) root_keys: RootKeyMaterial,
    pub(crate) accepted_legal_terms_version: String,
    pub(crate) user_id: Option<String>,
    pub(crate) root_container_id: Option<String>,
    pub(crate) device_label: Option<String>,
    pub(crate) device_descriptor: Option<UserDeviceDescriptor>,
    pub(crate) organization_profile_name: Option<String>,
    pub(crate) roster_profile_nickname: Option<String>,
    pub(crate) system_containers: Vec<ProvisionedSystemContainerSpec>,
}

/// Boxed payload for [`AuthWorkflowSpec::EnrollDevice`].
pub(crate) struct EnrollDeviceSpec {
    pub(crate) user_id: String,
    pub(crate) root_keys: RootKeyMaterial,
    pub(crate) label: Option<String>,
    pub(crate) descriptor: Option<UserDeviceDescriptor>,
    /// True when launched by background enrollment retry (must never replace a `Removed` row).
    pub(crate) from_retry: bool,
}

/// Boxed payload for [`AuthWorkflowSpec::ListDevices`].
pub(crate) struct ListDevicesSpec {
    pub(crate) user_id: String,
    pub(crate) root_signing_public_key: Vec<u8>,
    pub(crate) root_recovery_public_key: Vec<u8>,
    pub(crate) unwrap_secret_key: Option<Zeroizing<Vec<u8>>>,
    pub(crate) current_device_id: Option<String>,
}

/// Boxed payload for [`AuthWorkflowSpec::UpdateDeviceField`].
pub(crate) struct UpdateDeviceFieldSpec {
    pub(crate) user_id: String,
    pub(crate) root_signing_public_key: Vec<u8>,
    pub(crate) root_recovery_public_key: Vec<u8>,
    pub(crate) actor: OwnedDeviceActor,
    pub(crate) target_device_id: String,
    pub(crate) update: DeviceFieldUpdate,
}

/// Boxed payload for [`AuthWorkflowSpec::RemoveDevice`].
pub(crate) struct RemoveDeviceSpec {
    pub(crate) user_id: String,
    pub(crate) root_signing_public_key: Vec<u8>,
    pub(crate) root_recovery_public_key: Vec<u8>,
    pub(crate) actor: OwnedDeviceActor,
    pub(crate) target_device_id: String,
    pub(crate) organization_id: Option<String>,
}

/// Boxed payload for [`AuthWorkflowSpec::TwoFactorEnable`].
pub(crate) struct TwoFactorEnableSpec {
    pub(crate) root_signing_public_key: Vec<u8>,
    pub(crate) root_signing_secret_key: Zeroizing<Vec<u8>>,
    pub(crate) setup_challenge: String,
    pub(crate) totp_code: Zeroizing<String>,
    pub(crate) remember_device: bool,
}

/// Parsed `remoteAuthWorkflow` operation specification (secrets zeroized on drop).
pub(crate) enum AuthWorkflowSpec {
    Login(Box<LoginSpec>),
    Logout,
    StartDevicePairing {
        descriptor: Option<Box<UserDeviceDescriptor>>,
        /// The account of the page. Its device here has to be unknown to the server.
        user_id: Option<String>,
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
    FinishDevicePairing(Box<FinishDevicePairingSpec>),
    InspectDevicePairing {
        pairing_token: Zeroizing<String>,
    },
    ApproveDevicePairing(Box<ApproveDevicePairingSpec>),
    RecoverWithSeedPhrase(Box<RecoverWithSeedPhraseSpec>),
    Register(Box<RegisterSpec>),
    EnrollDevice(Box<EnrollDeviceSpec>),
    ListDevices(Box<ListDevicesSpec>),
    /// `renameDevice` (a label) or `updateDeviceDescriptor`.
    UpdateDeviceField(Box<UpdateDeviceFieldSpec>),
    RemoveDevice(Box<RemoveDeviceSpec>),
    TwoFactorStatus,
    TwoFactorSetup {
        root_signing_public_key: Vec<u8>,
        root_signing_secret_key: Zeroizing<Vec<u8>>,
    },
    TwoFactorEnable(Box<TwoFactorEnableSpec>),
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
                | Self::FinishDevicePairing(_)
                | Self::InspectDevicePairing { .. }
                | Self::ApproveDevicePairing(_)
        )
    }

    pub(crate) const fn operation_name(&self) -> &'static str {
        self.operation().wire_name()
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
