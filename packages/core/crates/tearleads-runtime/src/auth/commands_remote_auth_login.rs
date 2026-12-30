//! `remoteAuthWorkflow` handlers & parsers for `login` (root or enrolled device
//! signing key), `logout`, and `recoverWithSeedPhrase`, plus transactional
//! in-memory pairing/session scratch for `WasmSyncRuntime`.

use std::cell::Cell;

use serde_json::Value;
use tearleads_engine::auth::device_pairing::is_unknown_sign_in_key;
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
use tearleads_engine::sync::{OwnDeviceFault, SyncError};
#[cfg(test)]
use zeroize::Zeroizing;

use crate::auth::commands_remote_auth::AuthExecCtx;
use crate::auth::commands_remote_auth_enroll::settle_root_sign_in;
#[cfg(test)]
use crate::auth::commands_remote_auth_key::SignInOffer;
use crate::auth::commands_remote_auth_parse::{AuthWorkflowSpec, OwnedTwoFactorInput};
#[cfg(test)]
use crate::auth::commands_remote_auth_parse::{parse_descriptor, parse_root_keys};
pub(crate) use crate::auth::commands_remote_auth_scratch::{
    AuthRuntimeScratch, AuthSessionTransition,
};
#[cfg(test)]
use crate::commands::{opt_bool, opt_str, req_str};
use crate::host_bridge::EngineHostCallbacks;
#[cfg(test)]
use crate::remote::remote_tape::opt_bool_tri;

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
    let has_root_keys = params.get("signingPublicKeyBase64").is_some();
    Ok(AuthWorkflowSpec::Login(Box::new(
        crate::auth::commands_remote_auth_parse::LoginSpec {
            offer: SignInOffer {
                user_id: opt_str(params, "userId")?.map(str::to_owned),
                root_keys: has_root_keys.then(|| parse_root_keys(params)).transpose()?,
                root_fingerprint: opt_str(params, "rootSigningKeyFingerprint")?.map(str::to_owned),
                add_device: opt_bool(params, "addDevice", false)?,
                sign_in_only: opt_bool(params, "signInOnly", false)?,
                descriptor: parse_descriptor(params, "descriptor")?,
            },
            challenge_hex: opt_str(params, "challengeHex")?.map(str::to_owned),
            two_factor: parse_optional_two_factor(params)?,
            two_factor_device_token: opt_str(params, "twoFactorDeviceToken")?
                .map(|s| Zeroizing::new(s.to_owned())),
            install_session: opt_bool_tri(params, "installSession")?,
        },
    )))
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_recover_seed_phrase_spec(
    params: &Value,
) -> Result<AuthWorkflowSpec, (&'static str, String)> {
    Ok(AuthWorkflowSpec::RecoverWithSeedPhrase(Box::new(
        crate::auth::commands_remote_auth_parse::RecoverWithSeedPhraseSpec {
            seed_phrase: Zeroizing::new(req_str(params, "seedPhrase")?.to_owned()),
            label: opt_str(params, "label")?.map(str::to_owned),
            descriptor: parse_descriptor(params, "descriptor")?,
            remove_other_devices: opt_bool(params, "removeOtherDevices", false)?,
            two_factor: parse_optional_two_factor(params)?,
            two_factor_device_token: opt_str(params, "twoFactorDeviceToken")?
                .map(|s| Zeroizing::new(s.to_owned())),
            expected_root_fingerprint: opt_str(params, "expectedRootFingerprint")?
                .map(str::to_owned),
            install_session: opt_bool_tri(params, "installSession")?,
        },
    )))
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
        AuthWorkflowSpec::Login(_) => exec_login(ctx, scratch, spec),
        AuthWorkflowSpec::Logout => {
            scratch.session_transition = AuthSessionTransition::Clear;
            logout_session(ctx.client)?;
            Ok((
                tearleads_engine::json_obj! { "loggedOut": true },
                vec!["runtime", "sync-queues", "system-monitor"],
            ))
        }
        AuthWorkflowSpec::RecoverWithSeedPhrase(_) => exec_recover_seed_phrase(ctx, scratch, spec),
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in login/logout/recovery handler".to_owned(),
        )),
    }
}

/// Follows the device head that the sign-in's answer names, so that an install
/// hears of a user key that another one made.
///
/// The sign-in stands either way. If only the keys cannot be read, the list that
/// was verified stays, so an older one is refused from then on. The install's own
/// state stays as it was, and the next sign-in looks again.
pub(crate) fn follow_device_head<H: EngineHostCallbacks>(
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
        record_sign_in_refusal(ctx, &err);
    }
}

/// Records what a sign-in refused to trust, if `err` is such a refusal.
pub(crate) fn record_sign_in_refusal<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    err: &SyncError,
) {
    record_keying_security_incident(
        ctx.storage,
        Some(ctx.client.api_origin()),
        "login",
        "principal",
        None,
        None,
        err,
        ctx.now_iso,
    );
}

#[inline(never)]
fn exec_login<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let AuthWorkflowSpec::Login(login) = spec else {
        return Err(SyncError::Protocol("expected Login spec".to_owned()));
    };
    let crate::auth::commands_remote_auth_parse::LoginSpec {
        offer,
        challenge_hex,
        two_factor,
        two_factor_device_token,
        install_session,
    } = login.as_ref();
    // A caller-supplied challenge (registration or explicit root-key recovery) uses the root key.
    let key = if challenge_hex.is_some() {
        offer.root_key(offer.user_id.clone())?
    } else {
        offer.pick(ctx.storage, ctx.client.api_origin())?
    };
    let is_device = key.device_id.is_some();
    let opts = build_auth_options(
        key.user_id.as_deref(),
        challenge_hex.as_deref(),
        two_factor.as_ref(),
        two_factor_device_token.as_deref().map(String::as_str),
    );
    let authed =
        authenticate_with_signing_key(ctx.client, ctx.rng, &key.public, &key.secret, &opts);
    let authed = authed.map_err(|err| {
        if is_device && is_unknown_sign_in_key(&err) {
            OwnDeviceFault::Unregistered.into()
        } else {
            err
        }
    })?;
    scratch.has_signed_in = true;
    let trusted_device = two_factor_device_token.as_deref().map(String::as_str);
    let (authed, enrollment_error) = if is_device {
        follow_device_head(ctx, &authed);
        (authed, None)
    } else {
        settle_root_sign_in(ctx, scratch, offer, trusted_device, authed)?
    };
    let root_container_id =
        scratch.accept_root(ctx.storage, ctx.client.api_origin(), &authed, ctx.now_iso)?;
    if install_session.unwrap_or(true) {
        scratch.session_transition = AuthSessionTransition::install(&authed, trusted_device);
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
            "sessionInstalled": false,
            "enrollmentError": enrollment_error,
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
    let AuthWorkflowSpec::RecoverWithSeedPhrase(recover) = spec else {
        return Err(SyncError::Protocol(
            "expected RecoverWithSeedPhrase spec".to_owned(),
        ));
    };
    let crate::auth::commands_remote_auth_parse::RecoverWithSeedPhraseSpec {
        seed_phrase,
        label,
        descriptor,
        remove_other_devices,
        two_factor,
        two_factor_device_token,
        expected_root_fingerprint,
        install_session,
    } = recover.as_ref();
    let auth_opts = build_auth_options(
        None,
        None,
        two_factor.as_ref(),
        two_factor_device_token.as_deref().map(String::as_str),
    );
    let found_removed = Cell::new(None);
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
            found_removed: Some(&found_removed),
        },
        ctx.now_iso,
    );
    scratch.removed_for = found_removed.into_inner();
    match outcome? {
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

#[cfg(test)]
#[path = "tests_sign_in_device_head.rs"]
mod tests_sign_in_device_head;
