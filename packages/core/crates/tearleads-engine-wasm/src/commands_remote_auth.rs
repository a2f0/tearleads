//! Step-driven Auth / Device / 2FA / Sessions remote workflow executor
//! (`remoteAuthWorkflow`) over dynamic port trait objects.

use serde_json::{Value, json};
use tearleads_engine::auth::device_enrollment::{
    DeviceEnrollmentOutcome, enroll_user_device, fetch_optional_verified_device_chain,
    self_pin_root_identity,
};
use tearleads_engine::auth::device_management::{
    list_user_devices, remove_user_device, rename_user_device, rotate_user_device_key_epoch,
};
use tearleads_engine::auth::register::{RegisterUserInput, RegisterUserOutcome, register_user};
use tearleads_engine::auth::sessions::{list_active_sessions, revoke_session};
use tearleads_engine::auth::two_factor::{
    TwoFactorStatus, begin_two_factor_setup, disable_two_factor, enable_two_factor,
    get_two_factor_status, regenerate_two_factor_recovery_codes,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::SyncHttpClient;

pub(crate) use crate::commands_remote_auth_parse::{AuthWorkflowSpec, parse_auth_workflow_spec};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync_effects::StepHttpPort;

struct AuthExecCtx<'a, 's, 'c, 'r, H: EngineHostCallbacks> {
    storage: &'a mut HostStoragePort<'s, H>,
    client: &'a mut SyncHttpClient<'c, StepHttpPort, FixedClock>,
    rng: &'a mut HostRng<'r, H>,
    now_iso: &'a str,
}

/// Executes a tape-driven auth/device/2FA/sessions workflow against concrete ports.
pub(crate) fn execute_auth_workflow<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut SyncHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    spec: &AuthWorkflowSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let mut ctx = AuthExecCtx {
        storage,
        client,
        rng,
        now_iso,
    };
    match spec {
        AuthWorkflowSpec::Register { .. } => execute_register(&mut ctx, spec),
        AuthWorkflowSpec::DeviceStateRead { .. } | AuthWorkflowSpec::EnrollDevice { .. } => {
            execute_device_enrollment(&mut ctx, spec)
        }
        AuthWorkflowSpec::ListDevices { .. } | AuthWorkflowSpec::RenameDevice { .. } => {
            execute_device_list_or_rename(&mut ctx, spec)
        }
        AuthWorkflowSpec::RemoveDevice { .. } | AuthWorkflowSpec::RotateDeviceKeyEpoch { .. } => {
            execute_device_remove_or_rotate(&mut ctx, spec)
        }
        _ => execute_two_factor_and_sessions(ctx.client, ctx.rng, spec),
    }
}

fn execute_register<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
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
    } = spec
    else {
        return Err(SyncError::Protocol("expected register spec".to_owned()));
    };
    let outcome = register_user(
        ctx.storage,
        ctx.client,
        &PureRustBulkCrypto,
        ctx.rng,
        &RegisterUserInput {
            root_keys,
            accepted_legal_terms_version,
            user_id: user_id.as_deref(),
            root_container_id: root_container_id.as_deref(),
            device_label: device_label.as_deref(),
            device_descriptor: device_descriptor.as_ref(),
            organization_profile_name: organization_profile_name.as_deref(),
            roster_profile_nickname: roster_profile_nickname.as_deref(),
            system_containers,
            now_iso: ctx.now_iso,
        },
    )?;
    let (data, slices) = match outcome {
        RegisterUserOutcome::Registered(id) => (
            json!({
                "outcome": "registered",
                "userId": id.user_id,
                "organizationId": id.organization_id,
                "rootContainerId": id.root_container_id,
                "rootBundleDigest": id.root_bundle_digest,
                "rootMetadataDocumentId": id.root_metadata_document_id,
                "organizationMetadataContainerId": id.organization_metadata_container_id,
                "rosterProfileContainerId": id.roster_profile_container_id,
                "deviceId": id.device_keys.device_id,
                "deviceChainStateHash": id.device_chain_state_hash,
                "loginChallenge": id.login_challenge,
                "commitLsn": id.commit_lsn,
                "commitLsnMode": id.commit_lsn_mode,
                "committedUpdateIds": id.committed_update_ids,
            }),
            vec!["runtime", "explorer", "org-manager", "system-monitor"],
        ),
        RegisterUserOutcome::LegalTermsOutdated {
            accepted_version,
            message,
        } => (
            json!({
                "outcome": "legal_terms_outdated",
                "acceptedVersion": accepted_version,
                "message": message,
            }),
            Vec::new(),
        ),
        RegisterUserOutcome::DuplicateSigningKey { message } => (
            json!({
                "outcome": "duplicate_signing_key",
                "message": message,
            }),
            Vec::new(),
        ),
    };
    Ok((data, slices))
}

fn execute_device_enrollment<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let crypto = &PureRustBulkCrypto;
    match spec {
        AuthWorkflowSpec::DeviceStateRead {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            self_pin_root,
        } => {
            if *self_pin_root {
                let api_origin = ctx.client.api_origin().to_owned();
                let _ = self_pin_root_identity(
                    ctx.storage,
                    &api_origin,
                    user_id,
                    root_signing_public_key,
                    root_recovery_public_key,
                    ctx.now_iso,
                )?;
            }
            let snap = fetch_optional_verified_device_chain(
                ctx.storage,
                ctx.client,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                ctx.now_iso,
            )?;
            let data = match snap {
                None => json!({ "present": false }),
                Some(s) => json!({
                    "present": true,
                    "headVersion": s.checkpoint.version,
                    "headStateHash": s.checkpoint.state_hash,
                    "activeDeviceCount": s.head_state.devices.len(),
                    "activeDeviceIds": s
                        .head_state
                        .devices
                        .iter()
                        .map(|d| d.device_id.as_str())
                        .collect::<Vec<_>>(),
                }),
            };
            Ok((data, vec!["runtime", "system-monitor"]))
        }
        AuthWorkflowSpec::EnrollDevice {
            user_id,
            root_keys,
            label,
            descriptor,
        } => {
            let outcome = enroll_user_device(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_keys,
                label.as_deref(),
                descriptor.as_ref(),
                ctx.now_iso,
            )?;
            let data = match outcome {
                DeviceEnrollmentOutcome::Enrolled {
                    enrollment,
                    chain_version,
                    chain_state_hash,
                    key_epoch_secrets,
                } => json!({
                    "outcome": "enrolled",
                    "deviceId": enrollment.device_id,
                    "chainVersion": chain_version,
                    "chainStateHash": chain_state_hash,
                    "keyEpochCount": key_epoch_secrets.len(),
                }),
                DeviceEnrollmentOutcome::Removed { enrollment } => json!({
                    "outcome": "removed",
                    "deviceId": enrollment.device_id,
                }),
            };
            Ok((data, vec!["runtime", "system-monitor"]))
        }
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in enrollment handler".to_owned(),
        )),
    }
}

fn execute_device_list_or_rename<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let crypto = &PureRustBulkCrypto;
    match spec {
        AuthWorkflowSpec::ListDevices {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            unwrap_secret_key,
            current_device_id,
        } => {
            let devices = list_user_devices(
                ctx.storage,
                ctx.client,
                crypto,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                unwrap_secret_key,
                current_device_id.as_deref(),
                ctx.now_iso,
            )?;
            let items: Vec<Value> = devices
                .into_iter()
                .map(|d| {
                    json!({
                        "deviceId": d.device_id,
                        "signingKeyFingerprint": d.signing_key_fingerprint,
                        "encapsulationKeyFingerprint": d.encapsulation_key_fingerprint,
                        "addedAt": d.added_at,
                        "label": d.label,
                        "descriptor": d.descriptor.map(|desc| json!({
                            "platform": desc.platform.as_str(),
                            "os": desc.os,
                        })),
                        "isCurrentDevice": d.is_current_device,
                    })
                })
                .collect();
            Ok((json!({ "devices": items }), Vec::new()))
        }
        AuthWorkflowSpec::RenameDevice {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            target_device_id,
            new_label,
        } => {
            let res = rename_user_device(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                actor.borrow(),
                target_device_id,
                new_label.as_deref(),
                ctx.now_iso,
            )?;
            Ok((
                json!({
                    "deviceId": res.device_id,
                    "label": res.label,
                    "version": res.version,
                    "stateHash": res.state_hash,
                }),
                vec!["runtime", "system-monitor"],
            ))
        }
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in device list/rename handler".to_owned(),
        )),
    }
}

fn execute_device_remove_or_rotate<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let crypto = &PureRustBulkCrypto;
    match spec {
        AuthWorkflowSpec::RemoveDevice {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            target_device_id,
        } => {
            let res = remove_user_device(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                actor.borrow(),
                target_device_id,
                ctx.now_iso,
            )?;
            Ok((
                json!({
                    "removedDeviceId": res.removed_device_id,
                    "version": res.version,
                    "keyEpoch": res.key_epoch,
                    "stateHash": res.state_hash,
                    "removedCurrentDevice": res.removed_current_device,
                    "keyEpochCount": res.key_epoch_secrets.len(),
                }),
                vec!["runtime", "system-monitor"],
            ))
        }
        AuthWorkflowSpec::RotateDeviceKeyEpoch {
            user_id,
            root_signing_public_key,
            root_recovery_public_key,
            actor,
        } => {
            let res = rotate_user_device_key_epoch(
                ctx.storage,
                ctx.client,
                crypto,
                ctx.rng,
                user_id,
                root_signing_public_key,
                root_recovery_public_key,
                actor.borrow(),
                ctx.now_iso,
            )?;
            Ok((
                json!({
                    "version": res.version,
                    "keyEpoch": res.key_epoch,
                    "stateHash": res.state_hash,
                    "keyEpochCount": res.key_epoch_secrets.len(),
                }),
                vec!["runtime", "system-monitor"],
            ))
        }
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in device remove/rotate handler".to_owned(),
        )),
    }
}

fn execute_two_factor_and_sessions<H: EngineHostCallbacks>(
    client: &mut SyncHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        AuthWorkflowSpec::TwoFactorStatus => {
            let st = get_two_factor_status(client)?;
            Ok((encode_two_factor_status(&st), Vec::new()))
        }
        AuthWorkflowSpec::TwoFactorSetup {
            root_signing_public_key,
            root_signing_secret_key,
        } => {
            let setup = begin_two_factor_setup(
                client,
                rng,
                root_signing_public_key,
                root_signing_secret_key,
            )?;
            Ok((
                json!({
                    "otpauthUri": setup.otpauth_uri.as_str(),
                    "secret": setup.secret.as_str(),
                    "setupChallenge": setup.setup_challenge,
                }),
                Vec::new(),
            ))
        }
        AuthWorkflowSpec::TwoFactorEnable {
            root_signing_public_key,
            root_signing_secret_key,
            setup_challenge,
            totp_code,
            remember_device,
        } => {
            let res = enable_two_factor(
                client,
                rng,
                root_signing_public_key,
                root_signing_secret_key,
                setup_challenge,
                totp_code,
                *remember_device,
            )?;
            let codes: Vec<&str> = res.recovery_codes.iter().map(|c| c.as_str()).collect();
            Ok((
                json!({
                    "enabled": res.enabled,
                    "recoveryCodes": codes,
                    "deviceToken": res.device_token.as_deref().map(String::as_str),
                }),
                vec!["runtime", "system-monitor"],
            ))
        }
        AuthWorkflowSpec::TwoFactorDisable { code, method } => {
            let st = disable_two_factor(client, code, *method)?;
            Ok((
                encode_two_factor_status(&st),
                vec!["runtime", "system-monitor"],
            ))
        }
        AuthWorkflowSpec::TwoFactorRegenerateRecoveryCodes { code, method } => {
            let res = regenerate_two_factor_recovery_codes(client, code, *method)?;
            let codes: Vec<&str> = res.recovery_codes.iter().map(|c| c.as_str()).collect();
            Ok((json!({ "recoveryCodes": codes }), Vec::new()))
        }
        AuthWorkflowSpec::ListSessions => {
            let sessions = list_active_sessions(client)?;
            let items: Vec<Value> = sessions
                .into_iter()
                .map(|s| {
                    json!({
                        "id": s.id,
                        "createdAt": s.created_at,
                        "lastActiveAt": s.last_active_at,
                        "deviceId": s.device_id,
                        "ipAddresses": s.ip_addresses,
                        "lastActiveIp": s.last_active_ip,
                        "isCurrent": s.is_current,
                        "signingKeyFingerprint": s.signing_key_fingerprint,
                    })
                })
                .collect();
            Ok((json!({ "sessions": items }), Vec::new()))
        }
        AuthWorkflowSpec::RevokeSession { session_id } => {
            let revoked = revoke_session(client, session_id)?;
            Ok((
                json!({
                    "sessionId": session_id,
                    "revoked": revoked,
                }),
                if revoked {
                    vec!["runtime", "system-monitor"]
                } else {
                    Vec::new()
                },
            ))
        }
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in 2FA/session handler".to_owned(),
        )),
    }
}

fn encode_two_factor_status(st: &TwoFactorStatus) -> Value {
    json!({
        "enabled": st.enabled,
        "recoveryCodesRemaining": st.recovery_codes_remaining,
        "requiredByOrganizationIds": st.required_by_organization_ids,
        "sessionVerified": st.session_verified,
    })
}
