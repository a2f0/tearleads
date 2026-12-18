//! Shared typed Protobuf decoders for remote auth/org workflow sub-messages
//! (`RemoteRootKeys`, `RemoteDeviceDescriptor`, `RemoteDeviceActor`,
//! `RemoteTwoFactorInput`, `RemoteProvisionedSystemContainer`).

use tearleads_engine::auth::device_enrollment::RootKeyMaterial;
use tearleads_engine::auth::device_keys::{UserDeviceDescriptor, UserDevicePlatform};
use tearleads_engine::auth::register::ProvisionedSystemContainerSpec;
use tearleads_engine::auth::two_factor::TwoFactorMethod;
use tearleads_proto::engine::v1::{
    RemoteDeviceActor, RemoteDeviceActorKind, RemoteDeviceDescriptor, RemoteDevicePlatform,
    RemoteProvisionedSystemContainer, RemoteRootKeys, RemoteTwoFactorInput, RemoteTwoFactorMethod,
};
use zeroize::Zeroizing;

use crate::commands_remote_auth_parse::{OwnedDeviceActor, OwnedTwoFactorInput};
use crate::proto_dispatch::{
    EngineProtoError, require_non_empty, require_opt_non_empty, validate_opt_non_empty,
};

pub(crate) fn require_bytes(
    raw: Option<&Vec<u8>>,
    field: &str,
) -> Result<Vec<u8>, EngineProtoError> {
    let bytes = raw.filter(|b| !b.is_empty()).ok_or_else(|| {
        EngineProtoError::invalid_argument(format!("missing non-empty '{field}'"))
    })?;
    Ok(bytes.clone())
}

pub(crate) fn require_secret_bytes(
    raw: Option<&Vec<u8>>,
    field: &str,
) -> Result<Zeroizing<Vec<u8>>, EngineProtoError> {
    require_bytes(raw, field).map(Zeroizing::new)
}

pub(crate) fn require_slice_non_empty(
    bytes: &[u8],
    field: &str,
) -> Result<Vec<u8>, EngineProtoError> {
    if bytes.is_empty() {
        return Err(EngineProtoError::invalid_argument(format!(
            "missing non-empty '{field}'"
        )));
    }
    Ok(bytes.to_vec())
}

pub(crate) fn opt_string(
    raw: Option<&str>,
    field: &str,
) -> Result<Option<String>, EngineProtoError> {
    Ok(validate_opt_non_empty(raw, field)?.map(str::to_owned))
}

pub(crate) fn opt_secret_string(
    raw: Option<&str>,
    field: &str,
) -> Result<Option<Zeroizing<String>>, EngineProtoError> {
    Ok(validate_opt_non_empty(raw, field)?.map(|s| Zeroizing::new(s.to_owned())))
}

pub(crate) fn decode_root_keys(
    raw: Option<&RemoteRootKeys>,
) -> Result<RootKeyMaterial, EngineProtoError> {
    let keys =
        raw.ok_or_else(|| EngineProtoError::invalid_argument("missing required 'rootKeys'"))?;
    Ok(RootKeyMaterial {
        signing_public_key: require_slice_non_empty(&keys.signing_public_key, "signingPublicKey")?,
        signing_secret_key: Zeroizing::new(require_slice_non_empty(
            &keys.signing_secret_key,
            "signingSecretKey",
        )?),
        recovery_public_key: require_slice_non_empty(
            &keys.recovery_public_key,
            "recoveryPublicKey",
        )?,
        recovery_secret_key: Zeroizing::new(require_slice_non_empty(
            &keys.recovery_secret_key,
            "recoverySecretKey",
        )?),
    })
}

pub(crate) fn decode_descriptor(
    raw: &RemoteDeviceDescriptor,
) -> Result<UserDeviceDescriptor, EngineProtoError> {
    let platform = match RemoteDevicePlatform::try_from(raw.platform) {
        Ok(RemoteDevicePlatform::Android) => UserDevicePlatform::Android,
        Ok(RemoteDevicePlatform::Cli) => UserDevicePlatform::Cli,
        Ok(RemoteDevicePlatform::Desktop) => UserDevicePlatform::Desktop,
        Ok(RemoteDevicePlatform::Ios) => UserDevicePlatform::Ios,
        Ok(RemoteDevicePlatform::Web) => UserDevicePlatform::Web,
        _ => {
            return Err(EngineProtoError::invalid_argument(format!(
                "unknown device platform '{}'",
                raw.platform
            )));
        }
    };
    Ok(UserDeviceDescriptor {
        platform,
        os: opt_string(raw.os.as_deref(), "descriptor.os")?,
    })
}

pub(crate) fn decode_opt_descriptor(
    raw: Option<&RemoteDeviceDescriptor>,
) -> Result<Option<UserDeviceDescriptor>, EngineProtoError> {
    raw.map(decode_descriptor).transpose()
}

pub(crate) fn decode_device_actor(
    raw: Option<&RemoteDeviceActor>,
) -> Result<OwnedDeviceActor, EngineProtoError> {
    let actor =
        raw.ok_or_else(|| EngineProtoError::invalid_argument("missing required 'actor'"))?;
    match RemoteDeviceActorKind::try_from(actor.kind) {
        Ok(RemoteDeviceActorKind::Root) => Ok(OwnedDeviceActor::Root(decode_root_keys(
            actor.root_keys.as_ref(),
        )?)),
        Ok(RemoteDeviceActorKind::Device) => Ok(OwnedDeviceActor::Device {
            device_id: require_opt_non_empty(actor.device_id.as_deref(), "actor.deviceId")?
                .to_owned(),
            signing_secret_key: require_secret_bytes(
                actor.signing_secret_key.as_ref(),
                "actor.signingSecretKey",
            )?,
            encapsulation_secret_key: require_secret_bytes(
                actor.encapsulation_secret_key.as_ref(),
                "actor.encapsulationSecretKey",
            )?,
        }),
        Ok(RemoteDeviceActorKind::EnrolledDevice) => Ok(OwnedDeviceActor::EnrolledDevice),
        _ => Err(EngineProtoError::invalid_argument(format!(
            "unknown actor kind '{}'",
            actor.kind
        ))),
    }
}

pub(crate) fn decode_two_factor_method(
    raw: i32,
    field: &str,
) -> Result<TwoFactorMethod, EngineProtoError> {
    match RemoteTwoFactorMethod::try_from(raw) {
        Ok(RemoteTwoFactorMethod::Totp) => Ok(TwoFactorMethod::Totp),
        Ok(RemoteTwoFactorMethod::RecoveryCode) => Ok(TwoFactorMethod::RecoveryCode),
        _ => Err(EngineProtoError::invalid_argument(format!(
            "unknown {field} '{raw}'"
        ))),
    }
}

pub(crate) fn decode_opt_two_factor(
    raw: Option<&RemoteTwoFactorInput>,
) -> Result<Option<OwnedTwoFactorInput>, EngineProtoError> {
    let Some(tf) = raw else {
        return Ok(None);
    };
    let code = Zeroizing::new(require_non_empty(&tf.code, "twoFactor.code")?.to_owned());
    let method = decode_two_factor_method(tf.method, "twoFactor.method")?;
    Ok(Some(OwnedTwoFactorInput {
        code,
        method,
        remember_device: tf.remember_device,
        single_use_device_token: tf.single_use_device_token,
    }))
}

pub(crate) fn decode_operation_enum<T: TryFrom<i32>>(
    raw: i32,
    request_name: &str,
) -> Result<T, EngineProtoError> {
    T::try_from(raw).map_err(|_| {
        EngineProtoError::invalid_argument(format!("unknown {request_name} operation '{raw}'"))
    })
}

pub(crate) struct DecodedOrgProfileContainers {
    pub(crate) organization_profile_name: Option<String>,
    pub(crate) roster_profile_nickname: Option<String>,
    pub(crate) system_containers: Vec<ProvisionedSystemContainerSpec>,
}

pub(crate) fn decode_org_profile_and_containers(
    org_profile: Option<&str>,
    roster_nick: Option<&str>,
    containers: &[RemoteProvisionedSystemContainer],
) -> Result<DecodedOrgProfileContainers, EngineProtoError> {
    Ok(DecodedOrgProfileContainers {
        organization_profile_name: opt_string(org_profile, "organizationProfileName")?,
        roster_profile_nickname: opt_string(roster_nick, "rosterProfileNickname")?,
        system_containers: decode_system_containers(containers)?,
    })
}

pub(crate) fn decode_system_containers(
    items: &[RemoteProvisionedSystemContainer],
) -> Result<Vec<ProvisionedSystemContainerSpec>, EngineProtoError> {
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        out.push(ProvisionedSystemContainerSpec {
            slot_namespace: require_non_empty(
                &item.slot_namespace,
                "systemContainers.slotNamespace",
            )?
            .to_owned(),
            name: require_non_empty(&item.name, "systemContainers.name")?.to_owned(),
            icon: opt_string(item.icon.as_deref(), "systemContainers.icon")?,
        });
    }
    Ok(out)
}
