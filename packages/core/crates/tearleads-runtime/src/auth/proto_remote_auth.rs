//! Typed Protobuf decoder for `RemoteAuthWorkflowRequest`.

use serde_json::Value;
use tearleads_engine::auth::device_management::DeviceFieldUpdate;
use tearleads_proto::engine::v1::{RemoteAuthWorkflowOperation, RemoteAuthWorkflowRequest};
use zeroize::Zeroizing;

use crate::auth::commands_remote_auth_key::SignInOffer;
use crate::auth::commands_remote_auth_pairing_handoff::parse_pairing_handoff_value;
use crate::auth::commands_remote_auth_parse::{
    ApproveDevicePairingSpec, AuthWorkflowSpec, FinishDevicePairingSpec, ListDevicesSpec,
    LoginSpec, OwnedDeviceActor, OwnedTwoFactorInput, RecoverWithSeedPhraseSpec, RegisterSpec,
    RemoveDeviceSpec, TwoFactorEnableSpec, UpdateDeviceFieldSpec,
};
use crate::auth::proto_identity::InstalledRootIdentity;
use crate::auth::proto_remote_auth_shared::{
    decode_descriptor, decode_device_actor, decode_operation_enum, decode_opt_descriptor,
    decode_opt_two_factor, decode_org_profile_and_containers, decode_two_factor_method,
    opt_secret_string, opt_string, require_bytes, resolve_open_root_identity,
    verify_root_matches_public_keys, verify_root_matches_signing_public_key,
};
use crate::proto_dispatch::{EngineProtoError, require_opt_non_empty, validate_opt_non_empty};

fn decode_root_device_identity(
    req: &RemoteAuthWorkflowRequest,
) -> Result<(String, Vec<u8>, Vec<u8>), EngineProtoError> {
    Ok((
        require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned(),
        require_bytes(req.signing_public_key.as_ref(), "rootSigningPublicKey")?,
        require_bytes(req.recovery_public_key.as_ref(), "rootRecoveryPublicKey")?,
    ))
}

struct DeviceActorTarget {
    user_id: String,
    root_signing_public_key: Vec<u8>,
    root_recovery_public_key: Vec<u8>,
    actor: OwnedDeviceActor,
}

fn decode_device_actor_target(
    req: &RemoteAuthWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<DeviceActorTarget, EngineProtoError> {
    let (user_id, root_signing_public_key, root_recovery_public_key) =
        decode_root_device_identity(req)?;
    let actor = decode_device_actor(req.actor.as_ref(), open_root_identity)?;
    if let OwnedDeviceActor::Root(ref keys) = actor {
        verify_root_matches_public_keys(keys, &root_signing_public_key, &root_recovery_public_key)?;
    }
    Ok(DeviceActorTarget {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        actor,
    })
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
    open_root_identity: Option<&InstalledRootIdentity>,
    operation: &str,
) -> Result<(Vec<u8>, Zeroizing<Vec<u8>>), EngineProtoError> {
    let root_signing_public_key =
        require_bytes(req.signing_public_key.as_ref(), "rootSigningPublicKey")?;
    let fp = require_opt_non_empty(
        req.root_signing_key_fingerprint.as_deref(),
        "rootSigningKeyFingerprint",
    )?;
    let open = resolve_open_root_identity(open_root_identity, fp, operation)?;
    verify_root_matches_signing_public_key(open.keys(), &root_signing_public_key)?;
    Ok((
        root_signing_public_key,
        open.keys().signing_secret_key.clone(),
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

#[inline(never)]
fn decode_login(
    req: &RemoteAuthWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let requested_fp = opt_string(
        req.root_signing_key_fingerprint.as_deref(),
        "rootSigningKeyFingerprint",
    )?;
    let (root_keys, root_fingerprint) = if req.use_open_root_identity {
        let fp = requested_fp.ok_or_else(|| {
            EngineProtoError::invalid_argument("missing non-empty 'rootSigningKeyFingerprint'")
        })?;
        let open = resolve_open_root_identity(open_root_identity, &fp, "login")?;
        (Some(open.keys().clone()), Some(fp))
    } else {
        (None, requested_fp)
    };
    let (two_factor, two_factor_device_token, install_session) = decode_two_factor_tail(req)?;
    Ok(AuthWorkflowSpec::Login(Box::new(LoginSpec {
        offer: SignInOffer {
            user_id: opt_string(req.user_id.as_deref(), "userId")?,
            root_keys,
            root_fingerprint,
            add_device: req.add_device,
            sign_in_only: req.sign_in_only,
            descriptor: decode_opt_descriptor(req.descriptor.as_ref())?,
        },
        challenge_hex: opt_string(req.challenge_hex.as_deref(), "challengeHex")?,
        two_factor,
        two_factor_device_token,
        install_session,
    })))
}

#[inline(never)]
fn decode_recover_with_seed_phrase(
    req: &RemoteAuthWorkflowRequest,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let (two_factor, two_factor_device_token, install_session) = decode_two_factor_tail(req)?;
    Ok(AuthWorkflowSpec::RecoverWithSeedPhrase(Box::new(
        RecoverWithSeedPhraseSpec {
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
        },
    )))
}

#[inline(never)]
fn decode_register(
    req: &RemoteAuthWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let expected_fp = require_opt_non_empty(
        req.root_signing_key_fingerprint.as_deref(),
        "rootSigningKeyFingerprint",
    )?;
    let open = resolve_open_root_identity(open_root_identity, expected_fp, "register")?;
    let profile = decode_org_profile_and_containers(
        req.organization_profile_name.as_deref(),
        req.roster_profile_nickname.as_deref(),
        &req.system_containers,
    )?;
    Ok(AuthWorkflowSpec::Register(Box::new(RegisterSpec {
        root_keys: open.keys().clone(),
        accepted_legal_terms_version: require_opt_non_empty(
            req.accepted_legal_terms_version.as_deref(),
            "acceptedLegalTermsVersion",
        )?
        .to_owned(),
        user_id: opt_string(req.user_id.as_deref(), "userId")?,
        root_container_id: opt_string(req.root_container_id.as_deref(), "rootContainerId")?,
        device_label: opt_string(req.label.as_deref(), "deviceLabel")?,
        device_descriptor: decode_opt_descriptor(req.descriptor.as_ref())?,
        organization_profile_name: profile.organization_profile_name,
        roster_profile_nickname: profile.roster_profile_nickname,
        system_containers: profile.system_containers,
    })))
}

#[inline(never)]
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
    Ok(AuthWorkflowSpec::FinishDevicePairing(Box::new(
        FinishDevicePairingSpec {
            pairing_id,
            handoff,
            two_factor,
            two_factor_device_token,
            install_session,
        },
    )))
}

#[inline(never)]
fn decode_device_field_update(
    req: &RemoteAuthWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
    update: DeviceFieldUpdate,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let target = decode_device_actor_target(req, open_root_identity)?;
    Ok(AuthWorkflowSpec::UpdateDeviceField(Box::new(
        UpdateDeviceFieldSpec {
            user_id: target.user_id,
            root_signing_public_key: target.root_signing_public_key,
            root_recovery_public_key: target.root_recovery_public_key,
            actor: target.actor,
            target_device_id: require_opt_non_empty(
                req.target_device_id.as_deref(),
                "targetDeviceId",
            )?
            .to_owned(),
            update,
        },
    )))
}

#[inline(never)]
fn decode_list_devices(
    req: &RemoteAuthWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let (user_id, root_signing_public_key, root_recovery_public_key) =
        decode_root_device_identity(req)?;
    let unwrap_secret_key = if req.use_open_root_identity {
        let fp = require_opt_non_empty(
            req.root_signing_key_fingerprint.as_deref(),
            "rootSigningKeyFingerprint",
        )?;
        let open = resolve_open_root_identity(open_root_identity, fp, "listDevices")?;
        verify_root_matches_public_keys(
            open.keys(),
            &root_signing_public_key,
            &root_recovery_public_key,
        )?;
        Some(open.keys().recovery_secret_key.clone())
    } else {
        None
    };
    Ok(AuthWorkflowSpec::ListDevices(Box::new(ListDevicesSpec {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        unwrap_secret_key,
        current_device_id: opt_string(req.current_device_id.as_deref(), "currentDeviceId")?,
    })))
}

#[inline(never)]
fn decode_update_device_descriptor(
    req: &RemoteAuthWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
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
    decode_device_field_update(req, open_root_identity, update)
}

#[inline(never)]
fn decode_two_factor_enable(
    req: &RemoteAuthWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let (root_signing_public_key, root_signing_secret_key) =
        decode_root_signing_keypair(req, open_root_identity, "twoFactorEnable")?;
    Ok(AuthWorkflowSpec::TwoFactorEnable(Box::new(
        TwoFactorEnableSpec {
            root_signing_public_key,
            root_signing_secret_key,
            setup_challenge: require_opt_non_empty(
                req.setup_challenge.as_deref(),
                "setupChallenge",
            )?
            .to_owned(),
            totp_code: Zeroizing::new(
                require_opt_non_empty(req.two_factor_code.as_deref(), "totpCode")?.to_owned(),
            ),
            remember_device: req.remember_device,
        },
    )))
}

#[inline(never)]
fn decode_approve_device_pairing(
    req: &RemoteAuthWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let target = decode_device_actor_target(req, open_root_identity)?;
    Ok(AuthWorkflowSpec::ApproveDevicePairing(Box::new(
        ApproveDevicePairingSpec {
            pairing_id: require_opt_non_empty(req.pairing_id.as_deref(), "pairingId")?.to_owned(),
            user_id: target.user_id,
            root_signing_public_key: target.root_signing_public_key,
            root_recovery_public_key: target.root_recovery_public_key,
            actor: target.actor,
            label: opt_string(req.label.as_deref(), "label")?,
        },
    )))
}

#[inline(never)]
fn decode_remove_device(
    req: &RemoteAuthWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let target = decode_device_actor_target(req, open_root_identity)?;
    Ok(AuthWorkflowSpec::RemoveDevice(Box::new(RemoveDeviceSpec {
        user_id: target.user_id,
        root_signing_public_key: target.root_signing_public_key,
        root_recovery_public_key: target.root_recovery_public_key,
        actor: target.actor,
        target_device_id: require_opt_non_empty(req.target_device_id.as_deref(), "targetDeviceId")?
            .to_owned(),
        organization_id: opt_string(req.organization_id.as_deref(), "organizationId")?,
    })))
}

/// Decodes a typed `RemoteAuthWorkflowRequest` into an [`AuthWorkflowSpec`].
pub(crate) fn decode_remote_auth_workflow_request(
    req: &RemoteAuthWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<AuthWorkflowSpec, EngineProtoError> {
    let op: RemoteAuthWorkflowOperation =
        decode_operation_enum(req.operation, "RemoteAuthWorkflowRequest")?;
    let pairing_id =
        || require_opt_non_empty(req.pairing_id.as_deref(), "pairingId").map(str::to_owned);
    match op {
        RemoteAuthWorkflowOperation::Unspecified => Err(EngineProtoError::invalid_argument(
            "missing required 'operation' on RemoteAuthWorkflowRequest",
        )),
        RemoteAuthWorkflowOperation::Login => decode_login(req, open_root_identity),
        RemoteAuthWorkflowOperation::Logout => Ok(AuthWorkflowSpec::Logout),
        RemoteAuthWorkflowOperation::RecoverWithSeedPhrase => decode_recover_with_seed_phrase(req),
        RemoteAuthWorkflowOperation::Register => decode_register(req, open_root_identity),
        RemoteAuthWorkflowOperation::StartDevicePairing => {
            Ok(AuthWorkflowSpec::StartDevicePairing {
                descriptor: decode_opt_descriptor(req.descriptor.as_ref())?.map(Box::new),
                user_id: opt_string(req.user_id.as_deref(), "userId")?,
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
        RemoteAuthWorkflowOperation::ApproveDevicePairing => {
            decode_approve_device_pairing(req, open_root_identity)
        }
        RemoteAuthWorkflowOperation::ListDevices => decode_list_devices(req, open_root_identity),
        RemoteAuthWorkflowOperation::RenameDevice => {
            let label = opt_string(req.label.as_deref(), "newLabel")?;
            decode_device_field_update(req, open_root_identity, DeviceFieldUpdate::Label(label))
        }
        RemoteAuthWorkflowOperation::UpdateDeviceDescriptor => {
            decode_update_device_descriptor(req, open_root_identity)
        }
        RemoteAuthWorkflowOperation::RemoveDevice => decode_remove_device(req, open_root_identity),
        RemoteAuthWorkflowOperation::TwoFactorStatus => Ok(AuthWorkflowSpec::TwoFactorStatus),
        RemoteAuthWorkflowOperation::TwoFactorSetup => {
            let (root_signing_public_key, root_signing_secret_key) =
                decode_root_signing_keypair(req, open_root_identity, "twoFactorSetup")?;
            Ok(AuthWorkflowSpec::TwoFactorSetup {
                root_signing_public_key,
                root_signing_secret_key,
            })
        }
        RemoteAuthWorkflowOperation::TwoFactorEnable => {
            decode_two_factor_enable(req, open_root_identity)
        }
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

#[cfg(test)]
#[path = "tests_remote_auth_proto_decode.rs"]
mod decode_tests;
