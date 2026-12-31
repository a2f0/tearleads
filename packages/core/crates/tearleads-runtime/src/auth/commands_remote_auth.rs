//! Step-driven Auth / Device / 2FA / Sessions remote workflow executor
//! (`remoteAuthWorkflow`) over dynamic port trait objects.

use std::cell::Cell;

use serde_json::Value;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::auth::register::{RegisterUserInput, RegisterUserOutcome, register_user};
use tearleads_engine::auth::sessions::{list_active_sessions, revoke_session};
use tearleads_engine::auth::two_factor::{
    TwoFactorStatus, begin_two_factor_setup, disable_two_factor, enable_two_factor,
    get_two_factor_status, regenerate_two_factor_recovery_codes,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::auth::commands_remote_auth_devices::{
    execute_device_enrollment, execute_device_field_update,
};
use crate::auth::commands_remote_auth_login::{AuthRuntimeScratch, execute_login_logout_recovery};
use crate::auth::commands_remote_auth_pairing::execute_device_pairing;
pub(crate) use crate::auth::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::auth::commands_remote_auth_removal::execute_device_removal;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync::sync_effects::StepHttpPort;

pub(crate) struct AuthExecCtx<'a, 's, 'c, 'r, H: EngineHostCallbacks> {
    pub(crate) storage: &'a mut HostStoragePort<'s, H>,
    pub(crate) client: &'a mut SyncHttpClient<'c, StepHttpPort, FixedClock>,
    pub(crate) rng: &'a mut HostRng<'r, H>,
    pub(crate) executor: Option<&'a mut DefaultSyncLaneExecutor>,
    pub(crate) now_iso: &'a str,
}

pub(crate) struct AuthWorkflowExecCtx<'a, 's, 'c, 'r, H: EngineHostCallbacks> {
    pub(crate) storage: &'a mut HostStoragePort<'s, H>,
    pub(crate) admin: &'a mut AdminHttpClient<'c, StepHttpPort, FixedClock>,
    pub(crate) rng: &'a mut HostRng<'r, H>,
    pub(crate) held: &'a mut HeldProjectionCitations,
    pub(crate) executor: Option<&'a mut DefaultSyncLaneExecutor>,
    pub(crate) auth_scratch: &'a mut AuthRuntimeScratch,
    pub(crate) now_ms: u64,
    pub(crate) now_iso: &'a str,
}

impl<'a, 's, 'c, 'r, H: EngineHostCallbacks> AuthWorkflowExecCtx<'a, 's, 'c, 'r, H> {
    fn into_auth_exec_ctx(self) -> (AuthExecCtx<'a, 's, 'c, 'r, H>, &'a mut AuthRuntimeScratch) {
        (
            AuthExecCtx {
                storage: self.storage,
                client: self.admin.as_sync_client_mut(),
                rng: self.rng,
                executor: self.executor,
                now_iso: self.now_iso,
            },
            self.auth_scratch,
        )
    }
}

/// Executes a tape-driven auth/device/2FA/sessions workflow against concrete ports.
pub(crate) fn execute_auth_workflow<H: EngineHostCallbacks>(
    exec: AuthWorkflowExecCtx<'_, '_, '_, '_, H>,
    spec: &AuthWorkflowSpec,
    removal_committed: &Cell<bool>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    if matches!(spec, AuthWorkflowSpec::RemoveDevice(_)) {
        return execute_device_removal(exec, spec, removal_committed);
    }
    let (mut ctx, auth_scratch) = exec.into_auth_exec_ctx();
    match spec {
        AuthWorkflowSpec::Login(_)
        | AuthWorkflowSpec::Logout
        | AuthWorkflowSpec::RecoverWithSeedPhrase(_) => {
            execute_login_logout_recovery(&mut ctx, auth_scratch, spec)
        }
        AuthWorkflowSpec::StartDevicePairing { .. }
        | AuthWorkflowSpec::PollDevicePairingStatus { .. }
        | AuthWorkflowSpec::CancelDevicePairing { .. }
        | AuthWorkflowSpec::ExportPairingSession { .. }
        | AuthWorkflowSpec::FinishDevicePairing(_)
        | AuthWorkflowSpec::InspectDevicePairing { .. }
        | AuthWorkflowSpec::ApproveDevicePairing(_) => {
            execute_device_pairing(&mut ctx, auth_scratch, spec)
        }
        AuthWorkflowSpec::Register(_) => execute_register(&mut ctx, auth_scratch, spec),
        AuthWorkflowSpec::EnrollDevice(_) => execute_device_enrollment(&mut ctx, spec),
        AuthWorkflowSpec::UpdateDeviceField(_) => execute_device_field_update(&mut ctx, spec),
        AuthWorkflowSpec::ListDevices(_) => Err(SyncError::Protocol(
            "verified reads do not run as replayed workflows".to_owned(),
        )),
        _ => execute_two_factor_and_sessions(ctx.client, ctx.rng, spec),
    }
}

fn execute_register<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let AuthWorkflowSpec::Register(reg) = spec else {
        return Err(SyncError::Protocol("expected register spec".to_owned()));
    };
    let crate::auth::commands_remote_auth_parse::RegisterSpec {
        root_keys,
        accepted_legal_terms_version,
        user_id,
        root_container_id,
        device_label,
        device_descriptor,
        organization_profile_name,
        roster_profile_nickname,
        system_containers,
    } = reg.as_ref();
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
        RegisterUserOutcome::Registered(id) => {
            scratch.primed_bootstrap = Some((id.user_id.clone(), id.primed));
            (
                tearleads_engine::json_obj! {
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
                },
                vec!["runtime", "explorer", "org-manager", "system-monitor"],
            )
        }
        RegisterUserOutcome::LegalTermsOutdated {
            accepted_version,
            message,
        } => (
            tearleads_engine::json_obj! {
                "outcome": "legal_terms_outdated",
                "acceptedVersion": accepted_version,
                "message": message,
            },
            Vec::new(),
        ),
        RegisterUserOutcome::DuplicateSigningKey { message } => (
            tearleads_engine::json_obj! {
                "outcome": "duplicate_signing_key",
                "message": message,
            },
            Vec::new(),
        ),
    };
    Ok((data, slices))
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
                tearleads_engine::json_obj! {
                    "otpauthUri": setup.otpauth_uri.as_str(),
                    "secret": setup.secret.as_str(),
                    "setupChallenge": setup.setup_challenge,
                },
                Vec::new(),
            ))
        }
        AuthWorkflowSpec::TwoFactorEnable(enable) => {
            let res = enable_two_factor(
                client,
                rng,
                &enable.root_signing_public_key,
                &enable.root_signing_secret_key,
                &enable.setup_challenge,
                &enable.totp_code,
                enable.remember_device,
            )?;
            let codes: Vec<&str> = res.recovery_codes.iter().map(|c| c.as_str()).collect();
            Ok((
                tearleads_engine::json_obj! {
                    "enabled": res.enabled,
                    "recoveryCodes": codes,
                    "deviceToken": res.device_token.as_deref().map(String::as_str),
                },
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
            Ok((
                tearleads_engine::json_obj! { "recoveryCodes": codes },
                Vec::new(),
            ))
        }
        AuthWorkflowSpec::ListSessions => {
            let sessions = list_active_sessions(client)?;
            Ok((encode_active_sessions(sessions), Vec::new()))
        }
        AuthWorkflowSpec::RevokeSession { session_id } => {
            let revoked = revoke_session(client, session_id)?;
            Ok((
                tearleads_engine::json_obj! {
                    "sessionId": session_id,
                    "revoked": revoked,
                },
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

fn encode_active_sessions(
    sessions: Vec<tearleads_engine::auth::sessions::UserSessionSummary>,
) -> Value {
    let items: Vec<Value> = sessions
        .into_iter()
        .map(|s| {
            tearleads_engine::json_obj! {
                "id": s.id,
                "createdAt": s.created_at,
                "lastActiveAt": s.last_active_at,
                "deviceId": s.device_id,
                "ipAddresses": s.ip_addresses,
                "lastActiveIp": s.last_active_ip,
                "isCurrent": s.is_current,
                "signingKeyFingerprint": s.signing_key_fingerprint,
            }
        })
        .collect();
    tearleads_engine::json_obj! { "sessions": items }
}

fn encode_two_factor_status(st: &TwoFactorStatus) -> Value {
    tearleads_engine::json_obj! {
        "enabled": st.enabled,
        "recoveryCodesRemaining": st.recovery_codes_remaining,
        "requiredByOrganizationIds": &st.required_by_organization_ids,
        "sessionVerified": st.session_verified,
    }
}
