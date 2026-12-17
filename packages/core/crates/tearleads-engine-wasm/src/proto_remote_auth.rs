//! Typed Protobuf decoder for `RemoteAuthWorkflowRequest`.

use serde_json::Value;
use tearleads_engine::auth::device_management::DeviceFieldUpdate;
use tearleads_proto::engine::v1::{RemoteAuthWorkflowOperation, RemoteAuthWorkflowRequest};
use zeroize::Zeroizing;

use crate::commands_remote_auth_pairing_handoff::parse_pairing_handoff_value;
use crate::commands_remote_auth_parse::{AuthWorkflowSpec, OwnedDeviceActor, OwnedTwoFactorInput};
use crate::proto_dispatch::{EngineProtoError, require_opt_non_empty, validate_opt_non_empty};
use crate::proto_remote_auth_shared::{
    decode_descriptor, decode_device_actor, decode_opt_descriptor, decode_opt_two_factor,
    decode_root_keys, decode_system_containers, decode_two_factor_method, opt_secret_string,
    opt_string, require_bytes, require_secret_bytes,
};

fn decode_root_device_identity(
    req: &RemoteAuthWorkflowRequest,
) -> Result<(String, Vec<u8>, Vec<u8>), EngineProtoError> {
    Ok((
        require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned(),
        require_bytes(req.signing_public_key.as_ref(), "rootSigningPublicKey")?,
        require_bytes(req.recovery_public_key.as_ref(), "rootRecoveryPublicKey")?,
    ))
}

fn decode_device_actor_identity(
    req: &RemoteAuthWorkflowRequest,
) -> Result<(String, Vec<u8>, Vec<u8>, OwnedDeviceActor), EngineProtoError> {
    let (user_id, root_sig, root_rec) = decode_root_device_identity(req)?;
    let actor = decode_device_actor(req.actor.as_ref())?;
    Ok((user_id, root_sig, root_rec, actor))
}

type TwoFactorTail = (
    Option<OwnedTwoFactorInput>,
    Option<Zeroizing<String>>,
    Option<bool>,
);

fn decode_two_factor_tail(
    req: &RemoteAuthWorkflowRequest,
) -> Result<TwoFactorTail, EngineProtoError> {
    Ok((
        decode_opt_two_factor(req.two_factor.as_ref())?,
        opt_secret_string(
            req.two_factor_device_token.as_deref(),
            "twoFactorDeviceToken",
        )?,
        req.install_session,
    ))
}

fn decode_root_signing_keypair(
    req: &RemoteAuthWorkflowRequest,
) -> Result<(Vec<u8>, Zeroizing<Vec<u8>>), EngineProtoError> {
    Ok((
        require_bytes(req.signing_public_key.as_ref(), "rootSigningPublicKey")?,
        require_secret_bytes(req.signing_secret_key.as_ref(), "rootSigningSecretKey")?,
    ))
}

fn decode_code_and_method(
    req: &RemoteAuthWorkflowRequest,
) -> Result<
    (
        Zeroizing<String>,
        tearleads_engine::auth::two_factor::TwoFactorMethod,
    ),
    EngineProtoError,
> {
    Ok((
        Zeroizing::new(require_opt_non_empty(req.two_factor_code.as_deref(), "code")?.to_owned()),
        decode_two_factor_method(req.two_factor_method, "method")?,
    ))
}

fn decode_login(req: &RemoteAuthWorkflowRequest) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let (signing_public_key, signing_secret_key) = if req.use_enrolled_device_key {
        (None, None)
    } else {
        (
            Some(require_bytes(
                req.signing_public_key.as_ref(),
                "signingPublicKey",
            )?),
            Some(require_secret_bytes(
                req.signing_secret_key.as_ref(),
                "signingSecretKey",
            )?),
        )
    };
    let (two_factor, two_factor_device_token, install_session) = decode_two_factor_tail(req)?;
    Ok(AuthWorkflowSpec::Login {
        user_id: opt_string(req.user_id.as_deref(), "userId")?,
        root_signing_key_fingerprint: opt_string(
            req.root_signing_key_fingerprint.as_deref(),
            "rootSigningKeyFingerprint",
        )?,
        use_enrolled_device_key: req.use_enrolled_device_key,
        signing_public_key,
        signing_secret_key,
        challenge_hex: opt_string(req.challenge_hex.as_deref(), "challengeHex")?,
        two_factor,
        two_factor_device_token,
        install_session,
    })
}

fn decode_recover_with_seed_phrase(
    req: &RemoteAuthWorkflowRequest,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let (two_factor, two_factor_device_token, install_session) = decode_two_factor_tail(req)?;
    Ok(AuthWorkflowSpec::RecoverWithSeedPhrase {
        seed_phrase: Zeroizing::new(
            require_opt_non_empty(req.seed_phrase.as_deref(), "seedPhrase")?.to_owned(),
        ),
        label: opt_string(req.label.as_deref(), "label")?,
        descriptor: decode_opt_descriptor(req.descriptor.as_ref())?,
        remove_other_devices: req.remove_other_devices,
        two_factor,
        two_factor_device_token,
        expected_root_fingerprint: opt_string(
            req.expected_root_fingerprint.as_deref(),
            "expectedRootFingerprint",
        )?,
        install_session,
    })
}

fn decode_register(req: &RemoteAuthWorkflowRequest) -> Result<AuthWorkflowSpec, EngineProtoError> {
    Ok(AuthWorkflowSpec::Register {
        root_keys: decode_root_keys(req.root_keys.as_ref())?,
        accepted_legal_terms_version: require_opt_non_empty(
            req.accepted_legal_terms_version.as_deref(),
            "acceptedLegalTermsVersion",
        )?
        .to_owned(),
        user_id: opt_string(req.user_id.as_deref(), "userId")?,
        root_container_id: opt_string(req.root_container_id.as_deref(), "rootContainerId")?,
        device_label: opt_string(req.label.as_deref(), "deviceLabel")?,
        device_descriptor: decode_opt_descriptor(req.descriptor.as_ref())?,
        organization_profile_name: opt_string(
            req.organization_profile_name.as_deref(),
            "organizationProfileName",
        )?,
        roster_profile_nickname: opt_string(
            req.roster_profile_nickname.as_deref(),
            "rosterProfileNickname",
        )?,
        system_containers: decode_system_containers(&req.system_containers)?,
    })
}

fn decode_finish_device_pairing(
    req: &RemoteAuthWorkflowRequest,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let pairing_id = require_opt_non_empty(req.pairing_id.as_deref(), "pairingId")?.to_owned();
    let handoff = match validate_opt_non_empty(
        req.pairing_session_handoff_json.as_deref(),
        "pairingSessionHandoffJson",
    )? {
        None => None,
        Some(raw_json) => {
            let parsed: Value = serde_json::from_str(raw_json).map_err(|err| {
                EngineProtoError::invalid_argument(format!(
                    "invalid 'pairingSessionHandoffJson': {err}"
                ))
            })?;
            Some(Box::new(
                parse_pairing_handoff_value(&parsed, &pairing_id)
                    .map_err(EngineProtoError::from_cmd_err)?,
            ))
        }
    };
    let (two_factor, two_factor_device_token, install_session) = decode_two_factor_tail(req)?;
    Ok(AuthWorkflowSpec::FinishDevicePairing {
        pairing_id,
        handoff,
        two_factor,
        two_factor_device_token,
        install_session,
    })
}

fn decode_approve_device_pairing(
    req: &RemoteAuthWorkflowRequest,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let (user_id, root_signing_public_key, root_recovery_public_key, decoded_actor) =
        decode_device_actor_identity(req)?;
    let actor = match decoded_actor {
        OwnedDeviceActor::EnrolledDevice => None,
        other => Some(other),
    };
    Ok(AuthWorkflowSpec::ApproveDevicePairing {
        pairing_id: require_opt_non_empty(req.pairing_id.as_deref(), "pairingId")?.to_owned(),
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        actor,
        label: opt_string(req.label.as_deref(), "label")?,
    })
}

fn decode_device_field_update(
    req: &RemoteAuthWorkflowRequest,
    update: DeviceFieldUpdate,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let (user_id, root_signing_public_key, root_recovery_public_key, actor) =
        decode_device_actor_identity(req)?;
    Ok(AuthWorkflowSpec::UpdateDeviceField {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        actor,
        target_device_id: require_opt_non_empty(req.target_device_id.as_deref(), "targetDeviceId")?
            .to_owned(),
        update,
    })
}

fn decode_list_devices(
    req: &RemoteAuthWorkflowRequest,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let (user_id, root_signing_public_key, root_recovery_public_key) =
        decode_root_device_identity(req)?;
    let unwrap_secret_key = match req.unwrap_secret_key.as_ref() {
        None => None,
        Some(bytes) if bytes.is_empty() => {
            return Err(EngineProtoError::invalid_argument(
                "optional field 'unwrapSecretKey' must not be empty",
            ));
        }
        Some(bytes) => Some(Zeroizing::new(bytes.clone())),
    };
    Ok(AuthWorkflowSpec::ListDevices {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        unwrap_secret_key,
        current_device_id: opt_string(req.current_device_id.as_deref(), "currentDeviceId")?,
    })
}

fn decode_update_device_descriptor(
    req: &RemoteAuthWorkflowRequest,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    if req.clear_descriptor && req.descriptor.is_some() {
        return Err(EngineProtoError::invalid_argument(
            "cannot set both 'descriptor' and 'clearDescriptor'",
        ));
    }
    let update = if req.clear_descriptor {
        DeviceFieldUpdate::Descriptor(None)
    } else if let Some(desc) = req.descriptor.as_ref() {
        DeviceFieldUpdate::Descriptor(Some(decode_descriptor(desc)?))
    } else {
        return Err(EngineProtoError::invalid_argument("missing 'descriptor'"));
    };
    decode_device_field_update(req, update)
}

fn decode_remove_or_rotate_device(
    req: &RemoteAuthWorkflowRequest,
    rotate: bool,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let (user_id, root_signing_public_key, root_recovery_public_key, actor) =
        decode_device_actor_identity(req)?;
    if rotate {
        Ok(AuthWorkflowSpec::RotateDeviceKeyEpoch {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
        })
    } else {
        Ok(AuthWorkflowSpec::RemoveDevice {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            target_device_id: require_opt_non_empty(
                req.target_device_id.as_deref(),
                "targetDeviceId",
            )?
            .to_owned(),
        })
    }
}

fn decode_two_factor_enable(
    req: &RemoteAuthWorkflowRequest,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let (root_signing_public_key, root_signing_secret_key) = decode_root_signing_keypair(req)?;
    Ok(AuthWorkflowSpec::TwoFactorEnable {
        root_signing_public_key,
        root_signing_secret_key,
        setup_challenge: require_opt_non_empty(req.setup_challenge.as_deref(), "setupChallenge")?
            .to_owned(),
        totp_code: Zeroizing::new(
            require_opt_non_empty(req.two_factor_code.as_deref(), "totpCode")?.to_owned(),
        ),
        remember_device: req.remember_device,
    })
}

/// Decodes a typed `RemoteAuthWorkflowRequest` into an [`AuthWorkflowSpec`].
pub(crate) fn decode_remote_auth_workflow_request(
    req: &RemoteAuthWorkflowRequest,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let op = RemoteAuthWorkflowOperation::try_from(req.operation).map_err(|_| {
        EngineProtoError::invalid_argument(format!(
            "unknown RemoteAuthWorkflowRequest operation '{}'",
            req.operation
        ))
    })?;
    let pairing_id =
        || require_opt_non_empty(req.pairing_id.as_deref(), "pairingId").map(str::to_owned);
    match op {
        RemoteAuthWorkflowOperation::Unspecified => Err(EngineProtoError::invalid_argument(
            "missing required 'operation' on RemoteAuthWorkflowRequest",
        )),
        RemoteAuthWorkflowOperation::Login => decode_login(req),
        RemoteAuthWorkflowOperation::Logout => Ok(AuthWorkflowSpec::Logout),
        RemoteAuthWorkflowOperation::RecoverWithSeedPhrase => decode_recover_with_seed_phrase(req),
        RemoteAuthWorkflowOperation::Register => decode_register(req),
        RemoteAuthWorkflowOperation::StartDevicePairing => {
            Ok(AuthWorkflowSpec::StartDevicePairing {
                descriptor: decode_opt_descriptor(req.descriptor.as_ref())?,
            })
        }
        RemoteAuthWorkflowOperation::PollDevicePairingStatus => {
            Ok(AuthWorkflowSpec::PollDevicePairingStatus {
                pairing_id: pairing_id()?,
            })
        }
        RemoteAuthWorkflowOperation::CancelDevicePairing => {
            Ok(AuthWorkflowSpec::CancelDevicePairing {
                pairing_id: pairing_id()?,
            })
        }
        RemoteAuthWorkflowOperation::ExportPairingSession => {
            Ok(AuthWorkflowSpec::ExportPairingSession {
                pairing_id: pairing_id()?,
            })
        }
        RemoteAuthWorkflowOperation::FinishDevicePairing => decode_finish_device_pairing(req),
        RemoteAuthWorkflowOperation::InspectDevicePairing => {
            Ok(AuthWorkflowSpec::InspectDevicePairing {
                pairing_token: Zeroizing::new(
                    require_opt_non_empty(req.pairing_token.as_deref(), "pairingToken")?.to_owned(),
                ),
            })
        }
        RemoteAuthWorkflowOperation::ApproveDevicePairing => decode_approve_device_pairing(req),
        RemoteAuthWorkflowOperation::DeviceStateRead => {
            let (user_id, root_signing_public_key, root_recovery_public_key) =
                decode_root_device_identity(req)?;
            Ok(AuthWorkflowSpec::DeviceStateRead {
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                self_pin_root: req.self_pin_root,
                use_cached_enrollment: req.use_cached_enrollment,
            })
        }
        RemoteAuthWorkflowOperation::EnrollDevice => Ok(AuthWorkflowSpec::EnrollDevice {
            user_id: require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned(),
            root_keys: decode_root_keys(req.root_keys.as_ref())?,
            label: opt_string(req.label.as_deref(), "label")?,
            descriptor: decode_opt_descriptor(req.descriptor.as_ref())?,
        }),
        RemoteAuthWorkflowOperation::ListDevices => decode_list_devices(req),
        RemoteAuthWorkflowOperation::RenameDevice => {
            let label = opt_string(req.label.as_deref(), "newLabel")?;
            decode_device_field_update(req, DeviceFieldUpdate::Label(label))
        }
        RemoteAuthWorkflowOperation::UpdateDeviceDescriptor => decode_update_device_descriptor(req),
        RemoteAuthWorkflowOperation::RemoveDevice => decode_remove_or_rotate_device(req, false),
        RemoteAuthWorkflowOperation::RotateDeviceKeyEpoch => {
            decode_remove_or_rotate_device(req, true)
        }
        RemoteAuthWorkflowOperation::TwoFactorStatus => Ok(AuthWorkflowSpec::TwoFactorStatus),
        RemoteAuthWorkflowOperation::TwoFactorSetup => {
            let (root_signing_public_key, root_signing_secret_key) =
                decode_root_signing_keypair(req)?;
            Ok(AuthWorkflowSpec::TwoFactorSetup {
                root_signing_public_key,
                root_signing_secret_key,
            })
        }
        RemoteAuthWorkflowOperation::TwoFactorEnable => decode_two_factor_enable(req),
        RemoteAuthWorkflowOperation::TwoFactorDisable => {
            let (code, method) = decode_code_and_method(req)?;
            Ok(AuthWorkflowSpec::TwoFactorDisable { code, method })
        }
        RemoteAuthWorkflowOperation::TwoFactorRegenerateRecoveryCodes => {
            let (code, method) = decode_code_and_method(req)?;
            Ok(AuthWorkflowSpec::TwoFactorRegenerateRecoveryCodes { code, method })
        }
        RemoteAuthWorkflowOperation::ListSessions => Ok(AuthWorkflowSpec::ListSessions),
        RemoteAuthWorkflowOperation::RevokeSession => Ok(AuthWorkflowSpec::RevokeSession {
            session_id: require_opt_non_empty(req.session_id.as_deref(), "sessionId")?.to_owned(),
        }),
    }
}
