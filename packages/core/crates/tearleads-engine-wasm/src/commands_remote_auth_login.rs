//! `remoteAuthWorkflow` handlers & parsers for `login` (root or enrolled device
//! signing key), `logout`, and `recoverWithSeedPhrase`, plus transactional
//! in-memory pairing/session scratch for `WasmSyncRuntime`.

use serde_json::Value;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::get_bound_user_id_for_signing_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::auth::device_enrollment::decode_enrollment_keys;
use tearleads_engine::auth::device_recovery::{
    SeedPhraseRecoveryOptions, SeedPhraseRecoveryOutcome, recover_with_seed_phrase,
};
use tearleads_engine::auth::enrolled_signer::{NamedDeviceHead, follow_named_device_head};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::auth::{
    AuthenticateOptions, AuthenticatedSession, TwoFactorCredential, authenticate_with_signing_key,
    logout_session,
};
use tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident;
use tearleads_engine::sync::{SyncError, hex_lower};
use zeroize::Zeroizing;

#[cfg(test)]
use crate::commands::{opt_bool, opt_str, req_str};
use crate::commands_remote_auth::AuthExecCtx;
#[cfg(test)]
use crate::commands_remote_auth_parse::parse_descriptor;
use crate::commands_remote_auth_parse::{AuthWorkflowSpec, OwnedTwoFactorInput};
pub(crate) use crate::commands_remote_auth_scratch::{AuthRuntimeScratch, AuthSessionTransition};
use crate::host_bridge::EngineHostCallbacks;
#[cfg(test)]
use crate::remote_tape::{opt_bool_tri, req_b64_bytes, req_b64_secret};

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_optional_two_factor(
    params: &Value,
) -> Result<Option<OwnedTwoFactorInput>, (&'static str, String)> {
    let Some(raw) = params.get("twoFactor") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let code = Zeroizing::new(req_str(raw, "code")?.to_owned());
    let method = match req_str(raw, "method")? {
        "totp" => tearleads_engine::auth::two_factor::TwoFactorMethod::Totp,
        "recovery_code" => tearleads_engine::auth::two_factor::TwoFactorMethod::RecoveryCode,
        other => {
            return Err((
                "invalid_params",
                format!("unknown twoFactor.method '{other}'"),
            ));
        }
    };
    let remember_device = opt_bool(raw, "rememberDevice", false)?;
    let single_use_device_token = opt_bool(raw, "singleUseDeviceToken", false)?;
    Ok(Some(OwnedTwoFactorInput {
        code,
        method,
        remember_device,
        single_use_device_token,
    }))
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_login_spec(params: &Value) -> Result<AuthWorkflowSpec, (&'static str, String)> {
    let use_enrolled_device_key = opt_bool(params, "useEnrolledDeviceKey", false)?;
    let (signing_public_key, signing_secret_key) = if use_enrolled_device_key {
        (None, None)
    } else {
        (
            Some(req_b64_bytes(params, "signingPublicKeyBase64")?),
            Some(req_b64_secret(params, "signingSecretKeyBase64")?),
        )
    };
    Ok(AuthWorkflowSpec::Login {
        user_id: opt_str(params, "userId")?.map(str::to_owned),
        root_signing_key_fingerprint: opt_str(params, "rootSigningKeyFingerprint")?
            .map(str::to_owned),
        use_enrolled_device_key,
        signing_public_key,
        signing_secret_key,
        challenge_hex: opt_str(params, "challengeHex")?.map(str::to_owned),
        two_factor: parse_optional_two_factor(params)?,
        two_factor_device_token: opt_str(params, "twoFactorDeviceToken")?
            .map(|s| Zeroizing::new(s.to_owned())),
        install_session: opt_bool_tri(params, "installSession")?,
    })
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_recover_seed_phrase_spec(
    params: &Value,
) -> Result<AuthWorkflowSpec, (&'static str, String)> {
    Ok(AuthWorkflowSpec::RecoverWithSeedPhrase {
        seed_phrase: Zeroizing::new(req_str(params, "seedPhrase")?.to_owned()),
        label: opt_str(params, "label")?.map(str::to_owned),
        descriptor: parse_descriptor(params, "descriptor")?,
        remove_other_devices: opt_bool(params, "removeOtherDevices", false)?,
        two_factor: parse_optional_two_factor(params)?,
        two_factor_device_token: opt_str(params, "twoFactorDeviceToken")?
            .map(|s| Zeroizing::new(s.to_owned())),
        expected_root_fingerprint: opt_str(params, "expectedRootFingerprint")?.map(str::to_owned),
        install_session: opt_bool_tri(params, "installSession")?,
    })
}

pub(crate) fn build_auth_options<'a>(
    user_id: Option<&'a str>,
    challenge_hex: Option<&'a str>,
    two_factor: Option<&'a OwnedTwoFactorInput>,
    two_factor_device_token: Option<&'a str>,
) -> AuthenticateOptions<'a> {
    let (tf_cred, remember_device, single_use_device_token) = match two_factor {
        Some(tf) => {
            let cred = match tf.method {
                tearleads_engine::auth::two_factor::TwoFactorMethod::Totp => {
                    TwoFactorCredential::TotpCode(tf.code.as_str())
                }
                tearleads_engine::auth::two_factor::TwoFactorMethod::RecoveryCode => {
                    TwoFactorCredential::RecoveryCode(tf.code.as_str())
                }
            };
            (Some(cred), tf.remember_device, tf.single_use_device_token)
        }
        None => (None, false, false),
    };
    AuthenticateOptions {
        user_id,
        challenge_hex,
        two_factor: tf_cred,
        remember_device,
        single_use_device_token,
        two_factor_device_token,
    }
}

#[inline(never)]
pub(crate) fn execute_login_logout_recovery<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        AuthWorkflowSpec::Login { .. } => exec_login(ctx, scratch, spec),
        AuthWorkflowSpec::Logout => {
            scratch.session_transition = AuthSessionTransition::Clear;
            logout_session(ctx.client)?;
            Ok((
                tearleads_engine::json_obj! { "loggedOut": true },
                vec!["runtime", "sync-queues", "system-monitor"],
            ))
        }
        AuthWorkflowSpec::RecoverWithSeedPhrase { .. } => {
            exec_recover_seed_phrase(ctx, scratch, spec)
        }
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in login/logout/recovery handler".to_owned(),
        )),
    }
}

struct ResolvedLoginKeys {
    pk: Vec<u8>,
    sk: Zeroizing<Vec<u8>>,
    user_id: Option<String>,
    device_id: Option<String>,
}

fn resolve_enrolled_login_keys<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    user_id: Option<&str>,
    root_signing_key_fingerprint: Option<&str>,
) -> Result<ResolvedLoginKeys, SyncError> {
    let api_origin = ctx.client.api_origin().to_owned();
    let uid = if let Some(u) = user_id {
        u.to_owned()
    } else {
        let root_fp = root_signing_key_fingerprint.ok_or_else(|| {
            SyncError::Protocol(
                "login with useEnrolledDeviceKey requires userId or rootSigningKeyFingerprint"
                    .to_owned(),
            )
        })?;
        get_bound_user_id_for_signing_key(ctx.storage, &api_origin, root_fp)?.ok_or_else(|| {
            SyncError::Protocol("no bound userId found for rootSigningKeyFingerprint".to_owned())
        })?
    };
    let row = get_user_device_enrollment(ctx.storage, &api_origin, &uid)?
        .ok_or_else(|| SyncError::Protocol("no enrolled device found for user".to_owned()))?;
    if row.status != DeviceEnrollmentStatus::Enrolled {
        return Err(SyncError::Protocol(format!(
            "stored device enrollment is not active (status={})",
            row.status.as_str()
        )));
    }
    let keys = decode_enrollment_keys(&row)?;
    Ok(ResolvedLoginKeys {
        pk: keys.signing_public_key,
        sk: keys.signing_secret_key,
        user_id: Some(uid),
        device_id: Some(keys.device_id),
    })
}

/// Follows the device head that the sign-in's answer names, so that an install
/// hears of a user key that another one made.
///
/// The sign-in stands either way. If only the keys cannot be read, the list that
/// was verified stays, so an older one is refused from then on. The install's own
/// state stays as it was, and the next sign-in looks again.
fn follow_device_head<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    authed: &AuthenticatedSession,
) {
    let head_hash = authed.user_device_head_state_hash.as_deref();
    let named = authed
        .user_device_head_version
        .zip(head_hash)
        .map(|(version, state_hash)| NamedDeviceHead {
            version,
            state_hash,
        });
    let user_id = &authed.session.user_id;
    let followed = follow_named_device_head(
        ctx.storage,
        ctx.client,
        &PureRustBulkCrypto,
        user_id,
        named,
        ctx.now_iso,
    );
    if let Err(err) = followed {
        let api_origin = ctx.client.api_origin().to_owned();
        record_keying_security_incident(
            ctx.storage,
            Some(&api_origin),
            "login",
            "principal",
            None,
            None,
            &err,
            ctx.now_iso,
        );
    }
}

#[inline(never)]
fn exec_login<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let AuthWorkflowSpec::Login {
        user_id,
        root_signing_key_fingerprint,
        use_enrolled_device_key,
        signing_public_key,
        signing_secret_key,
        challenge_hex,
        two_factor,
        two_factor_device_token,
        install_session,
    } = spec
    else {
        return Err(SyncError::Protocol("expected Login spec".to_owned()));
    };
    let resolved = if *use_enrolled_device_key {
        resolve_enrolled_login_keys(
            ctx,
            user_id.as_deref(),
            root_signing_key_fingerprint.as_deref(),
        )?
    } else {
        let pk = signing_public_key.clone().ok_or_else(|| {
            SyncError::Protocol("login missing signingPublicKeyBase64".to_owned())
        })?;
        let sk = signing_secret_key.clone().ok_or_else(|| {
            SyncError::Protocol("login missing signingSecretKeyBase64".to_owned())
        })?;
        ResolvedLoginKeys {
            pk,
            sk,
            user_id: user_id.clone(),
            device_id: None,
        }
    };

    let signing_fp = hex_lower(&sha256_bytes(&resolved.pk));
    let opts = build_auth_options(
        resolved.user_id.as_deref(),
        challenge_hex.as_deref(),
        two_factor.as_ref(),
        two_factor_device_token.as_deref().map(String::as_str),
    );
    let authed =
        authenticate_with_signing_key(ctx.client, ctx.rng, &resolved.pk, &resolved.sk, &opts)?;
    if *use_enrolled_device_key {
        follow_device_head(ctx, &authed);
    }
    let root_container_id =
        scratch.accept_root(ctx.storage, ctx.client.api_origin(), &authed, ctx.now_iso)?;
    if install_session.unwrap_or(true) {
        scratch.session_transition = AuthSessionTransition::install(
            &authed,
            two_factor_device_token.as_deref().map(String::as_str),
        );
    }
    let ws_ticket = authed
        .session
        .login_ws_ticket
        .as_ref()
        .map(|t| t.ticket.as_str());
    Ok((
        tearleads_engine::json_obj! {
                    "authenticated": true,
                    "userId": authed.session.user_id,
                    "token": authed.session.token,
                    "wsTicket": ws_ticket,
                    "organizationId": authed.organization_id,
                    "rootContainerId": root_container_id,
                    "isRoot": authed.is_root,
                    "twoFactorDeviceToken": authed.two_factor_device_token,
                    "userDeviceHeadVersion": authed.user_device_head_version,
                    "userDeviceHeadStateHash": authed.user_device_head_state_hash,
                    "signingKeyFingerprint": signing_fp,
                    "usedEnrolledDeviceKey": *use_enrolled_device_key,
                    "deviceId": resolved.device_id,
                    "sessionInstalled": false,
        },
        vec!["runtime", "sync-queues", "system-monitor"],
    ))
}

#[inline(never)]
fn exec_recover_seed_phrase<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let AuthWorkflowSpec::RecoverWithSeedPhrase {
        seed_phrase,
        label,
        descriptor,
        remove_other_devices,
        two_factor,
        two_factor_device_token,
        expected_root_fingerprint,
        install_session,
    } = spec
    else {
        return Err(SyncError::Protocol(
            "expected RecoverWithSeedPhrase spec".to_owned(),
        ));
    };
    let auth_opts = build_auth_options(
        None,
        None,
        two_factor.as_ref(),
        two_factor_device_token.as_deref().map(String::as_str),
    );
    let outcome = recover_with_seed_phrase(
        ctx.storage,
        ctx.client,
        &PureRustBulkCrypto,
        ctx.rng,
        seed_phrase.as_str(),
        &SeedPhraseRecoveryOptions {
            label: label.as_deref(),
            descriptor: descriptor.as_ref(),
            remove_other_devices: *remove_other_devices,
            two_factor: auth_opts.two_factor,
            remember_device: auth_opts.remember_device,
            two_factor_device_token: auth_opts.two_factor_device_token,
            expected_root_fingerprint: expected_root_fingerprint.as_deref(),
        },
        ctx.now_iso,
    )?;
    match outcome {
        SeedPhraseRecoveryOutcome::InvalidSeedPhrase { reason } => Ok((
            tearleads_engine::json_obj! {
                            "status": "invalid_seed_phrase",
                            "reason": reason,
            },
            Vec::new(),
        )),
        SeedPhraseRecoveryOutcome::Recovered(rec) => {
            let root_container_id = scratch.accept_root(
                ctx.storage,
                ctx.client.api_origin(),
                &rec.authenticated,
                ctx.now_iso,
            )?;
            if install_session.unwrap_or(true) {
                scratch.session_transition = AuthSessionTransition::install(
                    &rec.authenticated,
                    two_factor_device_token.as_deref().map(String::as_str),
                );
            }
            let ws_ticket = rec
                .authenticated
                .session
                .login_ws_ticket
                .as_ref()
                .map(|t| t.ticket.as_str());
            Ok((
                tearleads_engine::json_obj! {
                                    "status": "recovered",
                                    "userId": rec.authenticated.session.user_id,
                                    "deviceId": rec.enrollment.device_id,
                                    "token": rec.authenticated.session.token,
                                    "wsTicket": ws_ticket,
                                    "organizationId": rec.authenticated.organization_id,
                                    "rootContainerId": root_container_id,
                                    "isRoot": rec.authenticated.is_root,
                                    "twoFactorDeviceToken": rec.authenticated.two_factor_device_token,
                                    "chainVersion": rec.chain_version,
                                    "chainStateHash": rec.chain_state_hash,
                                    "keyEpoch": rec.key_epoch,
                                    "removedDeviceCount": rec.removed_device_count,
                                    "rootSigningKeyFingerprint": rec.root_signing_key_fingerprint,
                                    "rootRecoveryKeyFingerprint": rec.root_recovery_key_fingerprint,
                                    "keyEpochCount": rec.key_epoch_secrets.len(),
                                    "sessionInstalled": false,
                },
                vec!["runtime", "sync-queues", "system-monitor"],
            ))
        }
    }
}
