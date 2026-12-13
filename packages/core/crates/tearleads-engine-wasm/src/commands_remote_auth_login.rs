//! `remoteAuthWorkflow` handlers & parsers for `login` (root or enrolled device
//! signing key), `logout`, and `recoverWithSeedPhrase`, plus transactional
//! in-memory pairing/session scratch for `WasmSyncRuntime`.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::get_bound_user_id_for_signing_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::auth::device_enrollment::decode_enrollment_keys;
use tearleads_engine::auth::device_pairing::{DevicePairingCandidate, InitiatorPairingSession};
use tearleads_engine::auth::device_recovery::{
    SeedPhraseRecoveryOptions, SeedPhraseRecoveryOutcome, recover_with_seed_phrase,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::auth::{
    AuthenticateOptions, TwoFactorCredential, authenticate_with_signing_key, logout_session,
};
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::http::SessionContext;
use tearleads_engine::sync::{SyncError, hex_lower};
use zeroize::Zeroizing;

use crate::commands::{opt_bool, opt_str, req_str};
use crate::commands_remote_auth::AuthExecCtx;
use crate::commands_remote_auth_parse::{AuthWorkflowSpec, OwnedTwoFactorInput, parse_descriptor};
use crate::host_bridge::EngineHostCallbacks;
use crate::remote_tape::{opt_bool_tri, req_b64_bytes, req_b64_secret};
use crate::sync_runtime::WasmSyncRuntime;

pub(crate) const MAX_ACTIVE_PAIRINGS: usize = 8;

/// Closed state transition for the runtime auth session produced by a
/// `remoteAuthWorkflow` execution (making simultaneous install + clear
/// unrepresentable).
pub(crate) enum AuthSessionTransition {
    Unchanged,
    Install(Box<SessionContext>),
    Clear,
}

/// Transactional scratch copy of in-memory auth runtime state mutated during
/// `run_tape_step` and committed to `WasmSyncRuntime` on completion.
///
/// Note on crash-safety under WASM tape replay: `remote_tape.rs` rolls back the
/// SQLite savepoint on every `Yield` so each step replays deterministically.
/// Consequently, intermediate `Pending` enrollment and
/// `mark_pending_personal_org_rotation` writes issued by `device_recovery_enroll`
/// and `finish_device_pairing` before their final commit POST are persisted
/// atomically when the final HTTP response completes rather than prior to the
/// POST; if the tab crashes mid-POST, re-running seed-phrase recovery or device
/// pairing is idempotent.
pub(crate) struct AuthRuntimeScratch {
    pub(crate) initiator_pairings: BTreeMap<String, InitiatorPairingSession>,
    pub(crate) inspected_pairings: BTreeMap<String, DevicePairingCandidate>,
    pub(crate) session_transition: AuthSessionTransition,
    pub(crate) mutated_pairings: bool,
}

/// Outcome of committing an [`AuthRuntimeScratch`] session transition.
pub(crate) enum SessionInstallOutcome {
    NotRequested,
    Installed,
    Skipped { reason: &'static str },
}

impl SessionInstallOutcome {
    pub(crate) fn apply_to_payload(self, payload: &mut Value) {
        let Some(obj) = payload.as_object_mut() else {
            return;
        };
        match self {
            Self::Installed => {
                obj.insert("sessionInstalled".to_owned(), Value::Bool(true));
            }
            Self::Skipped { reason } => {
                obj.insert("sessionInstalled".to_owned(), Value::Bool(false));
                obj.insert(
                    "sessionInstallSkippedReason".to_owned(),
                    Value::String(reason.to_owned()),
                );
            }
            Self::NotRequested => {}
        }
    }
}

impl AuthRuntimeScratch {
    pub(crate) fn from_runtime(rt: &WasmSyncRuntime, copy_pairings: bool) -> Self {
        Self {
            initiator_pairings: if copy_pairings {
                rt.initiator_pairings.clone()
            } else {
                BTreeMap::new()
            },
            inspected_pairings: if copy_pairings {
                rt.inspected_pairings.clone()
            } else {
                BTreeMap::new()
            },
            session_transition: AuthSessionTransition::Unchanged,
            mutated_pairings: false,
        }
    }

    pub(crate) fn commit_to_runtime(self, rt: &mut WasmSyncRuntime) -> SessionInstallOutcome {
        if matches!(self.session_transition, AuthSessionTransition::Clear) {
            rt.finalize_remote_logout();
            return SessionInstallOutcome::NotRequested;
        }
        if self.mutated_pairings {
            rt.initiator_pairings = self.initiator_pairings;
            rt.inspected_pairings = self.inspected_pairings;
        }
        match self.session_transition {
            AuthSessionTransition::Install(session) => {
                if rt.engine.lifecycle() != SyncEngineLifecycle::Active {
                    return SessionInstallOutcome::Skipped {
                        reason: "sync_engine_not_active",
                    };
                }
                if rt.engine.config().user_id != session.user_id {
                    return SessionInstallOutcome::Skipped {
                        reason: "user_id_mismatch",
                    };
                }
                let _ = rt.set_session(*session);
                SessionInstallOutcome::Installed
            }
            AuthSessionTransition::Unchanged | AuthSessionTransition::Clear => {
                SessionInstallOutcome::NotRequested
            }
        }
    }
}

pub(crate) fn insert_bounded<V>(map: &mut BTreeMap<String, V>, key: String, value: V) {
    if !map.contains_key(&key) {
        while map.len() >= MAX_ACTIVE_PAIRINGS {
            let Some(oldest) = map.keys().next().cloned() else {
                break;
            };
            map.remove(&oldest);
        }
    }
    map.insert(key, value);
}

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
                json!({ "loggedOut": true }),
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
    let api_origin = ctx.client.api_origin().to_owned();
    let (pk, sk, resolved_uid, device_id): (
        Vec<u8>,
        Zeroizing<Vec<u8>>,
        Option<String>,
        Option<String>,
    ) = if *use_enrolled_device_key {
        let uid = if let Some(u) = user_id.as_deref() {
            u.to_owned()
        } else {
            let root_fp = root_signing_key_fingerprint.as_deref().ok_or_else(|| {
                SyncError::Protocol(
                    "login with useEnrolledDeviceKey requires userId or rootSigningKeyFingerprint"
                        .to_owned(),
                )
            })?;
            get_bound_user_id_for_signing_key(ctx.storage, &api_origin, root_fp)?.ok_or_else(
                || {
                    SyncError::Protocol(
                        "no bound userId found for rootSigningKeyFingerprint".to_owned(),
                    )
                },
            )?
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
        (
            keys.signing_public_key,
            keys.signing_secret_key,
            Some(uid),
            Some(keys.device_id),
        )
    } else {
        let pk = signing_public_key.clone().ok_or_else(|| {
            SyncError::Protocol("login missing signingPublicKeyBase64".to_owned())
        })?;
        let sk = signing_secret_key.clone().ok_or_else(|| {
            SyncError::Protocol("login missing signingSecretKeyBase64".to_owned())
        })?;
        (pk, sk, user_id.clone(), None)
    };

    let signing_fp = hex_lower(&sha256_bytes(&pk));
    let opts = build_auth_options(
        resolved_uid.as_deref(),
        challenge_hex.as_deref(),
        two_factor.as_ref(),
        two_factor_device_token.as_deref().map(String::as_str),
    );
    let authed = authenticate_with_signing_key(ctx.client, ctx.rng, &pk, &sk, &opts)?;
    if install_session.unwrap_or(true) {
        scratch.session_transition =
            AuthSessionTransition::Install(Box::new(authed.session.clone()));
    }
    let ws_ticket = authed
        .session
        .login_ws_ticket
        .as_ref()
        .map(|t| t.ticket.as_str());
    Ok((
        json!({
            "authenticated": true,
            "userId": authed.session.user_id,
            "token": authed.session.token,
            "wsTicket": ws_ticket,
            "organizationId": authed.organization_id,
            "rootContainerId": authed.root_container_id,
            "isRoot": authed.is_root,
            "twoFactorDeviceToken": authed.two_factor_device_token,
            "signingKeyFingerprint": signing_fp,
            "usedEnrolledDeviceKey": *use_enrolled_device_key,
            "deviceId": device_id,
            "sessionInstalled": false,
        }),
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
            json!({
                "status": "invalid_seed_phrase",
                "reason": reason,
            }),
            Vec::new(),
        )),
        SeedPhraseRecoveryOutcome::Recovered(rec) => {
            if install_session.unwrap_or(true) {
                scratch.session_transition =
                    AuthSessionTransition::Install(Box::new(rec.authenticated.session.clone()));
            }
            let ws_ticket = rec
                .authenticated
                .session
                .login_ws_ticket
                .as_ref()
                .map(|t| t.ticket.as_str());
            Ok((
                json!({
                    "status": "recovered",
                    "userId": rec.authenticated.session.user_id,
                    "deviceId": rec.enrollment.device_id,
                    "token": rec.authenticated.session.token,
                    "wsTicket": ws_ticket,
                    "organizationId": rec.authenticated.organization_id,
                    "rootContainerId": rec.authenticated.root_container_id,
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
                }),
                vec!["runtime", "sync-queues", "system-monitor"],
            ))
        }
    }
}
