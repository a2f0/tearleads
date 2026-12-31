//! Makes this install a device of the account that the root key has just opened.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::PortError;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, RootKeyMaterial,
    USER_DEVICE_STATE_CONFLICT_CODE, enroll_user_device,
};
use tearleads_engine::auth::device_keys::UserDeviceDescriptor;
use tearleads_engine::auth::device_pairing::is_unknown_sign_in_key;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::auth::{
    AuthenticateOptions, AuthenticatedSession, authenticate_with_signing_key, logout_session,
};
use tearleads_engine::sync::{OwnDeviceFault, SyncError};

use crate::auth::commands_remote_auth::AuthExecCtx;
use crate::auth::commands_remote_auth_key::{SignInKey, SignInOffer};
use crate::auth::commands_remote_auth_login::{follow_device_head, record_sign_in_refusal};
use crate::auth::commands_remote_auth_scratch::AuthRuntimeScratch;
use crate::host_bridge::EngineHostCallbacks;
use crate::remote::remote_tape::{RemoteWorkflowOpState, TapeRun, TapeSlot, TapeWorkflowOpState};
use crate::sync::sync_cancelled_workflows::{CancelReason, cancel_workflow};
use crate::sync::sync_effects::PendingHttpOp;
use crate::sync::sync_runtime::WasmSyncRuntime;

/// Maximum time a signed-in `Login` waits for inline device enrollment before
/// returning the verified session and deferring enrollment to [`crate::auth::enrollment_retry::EnrollmentRetry`].
pub(crate) const LOGIN_ENROLLMENT_TIMEOUT_MS: u64 = 10_000;

/// What it takes to repeat an enrollment without the page.
#[derive(Clone, Debug)]
pub(crate) struct OpenEnrollment {
    pub(crate) user_id: String,
    pub(crate) root_keys: RootKeyMaterial,
    pub(crate) descriptor: Option<UserDeviceDescriptor>,
}

/// How the enrollment that belongs to a sign-in ended.
#[derive(Debug, Default)]
pub(crate) enum SignInEnrollment {
    /// This install is a device of the account.
    #[default]
    Settled,
    Refused,
    /// It failed at `now_ms`, for a reason that can pass.
    Open {
        enrollment: Box<OpenEnrollment>,
        now_ms: u64,
    },
}

/// Whether a failed enrollment during sign-in may be retried while the session lasts.
/// Fails closed on security, integrity, auth, and non-conflict client refusals.
pub(crate) fn is_retryable_enrollment_error(err: &SyncError) -> bool {
    if crate::cmd_errors::is_deferrable_sync_err(err) {
        return true;
    }
    match err {
        SyncError::Port(PortError::Network(_)) => true,
        SyncError::HttpStatus(http) => match http.status {
            408 | 500..=599 => true,
            429 => !http
                .code
                .as_deref()
                .is_some_and(|c| c.starts_with("two_factor_")),
            409 => http.code.as_deref() == Some(USER_DEVICE_STATE_CONFLICT_CODE),
            _ => false,
        },
        _ => false,
    }
}

fn enrollment_outcome_for_error<H: EngineHostCallbacks>(
    ctx: &AuthExecCtx<'_, '_, '_, '_, H>,
    offer: &SignInOffer,
    user_id: &str,
    root_keys: &RootKeyMaterial,
    err: &SyncError,
) -> SignInEnrollment {
    if is_retryable_enrollment_error(err) {
        SignInEnrollment::Open {
            enrollment: Box::new(OpenEnrollment {
                user_id: user_id.to_owned(),
                root_keys: root_keys.clone(),
                descriptor: offer.descriptor.clone(),
            }),
            now_ms: ctx.client.now_ms(),
        }
    } else {
        SignInEnrollment::Refused
    }
}

/// Finishes a sign-in with the root key, which stands even if the enrollment fails. Returns
/// why it failed as well.
///
/// The server ties the session to the device that it enrolls, so that a removal of that device
/// ends it. An enrollment from before that got no answer tied nothing. So this signs in once more
/// then, with the device's own key. If that fails, the session of the root key stays.
///
/// # Errors
/// Returns [`OwnDeviceFault`] if the account does not list this install's device any more. Such an
/// install keeps no session.
#[inline(never)]
pub(crate) fn settle_root_sign_in<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    offer: &SignInOffer,
    trusted_device: Option<&str>,
    authed: AuthenticatedSession,
) -> Result<(AuthenticatedSession, Option<String>), SyncError> {
    let Some(root_keys) = offer.root_keys.as_ref().filter(|_| !offer.sign_in_only) else {
        return Ok((authed, None));
    };
    let user_id = &authed.session.user_id;
    let stored = match get_user_device_enrollment(ctx.storage, ctx.client.api_origin(), user_id) {
        Ok(row) => row.map(|r| r.status),
        Err(err) => {
            let err = SyncError::from(err);
            record_sign_in_refusal(ctx, &err);
            scratch.enrollment = enrollment_outcome_for_error(ctx, offer, user_id, root_keys, &err);
            return Ok((authed, Some(err.to_string())));
        }
    };
    if stored == Some(DeviceEnrollmentStatus::Enrolled) {
        // The registration that this sign-in follows did it.
        follow_device_head(ctx, &authed);
        return Ok((authed, None));
    }
    let outcome = enroll_user_device(
        ctx.storage,
        ctx.client,
        &PureRustBulkCrypto,
        ctx.rng,
        &EnrollUserDeviceInput {
            user_id,
            root_keys,
            label: None,
            descriptor: offer.descriptor.as_ref(),
            now_iso: ctx.now_iso,
        },
    );
    match outcome {
        Ok(DeviceEnrollmentOutcome::Enrolled { enrollment, .. }) => {
            if stored == Some(DeviceEnrollmentStatus::Pending) {
                let own = sign_in_as_device(ctx, trusted_device, authed, &enrollment)?;
                return Ok((own, None));
            }
            Ok((authed, None))
        }
        Ok(DeviceEnrollmentOutcome::Removed { .. }) => {
            let _ = logout_session(ctx.client);
            Err(OwnDeviceFault::Removed {
                user_id: user_id.clone(),
            }
            .into())
        }
        Err(err) => {
            record_sign_in_refusal(ctx, &err);
            scratch.enrollment = enrollment_outcome_for_error(ctx, offer, user_id, root_keys, &err);
            Ok((authed, Some(err.to_string())))
        }
    }
}

fn sign_in_as_device<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    trusted_device: Option<&str>,
    authed: AuthenticatedSession,
    device: &UserDeviceEnrollment,
) -> Result<AuthenticatedSession, SyncError> {
    let key = SignInKey::of_device(device)?;
    let remembered = authed.two_factor_device_token.as_deref();
    let options = AuthenticateOptions {
        user_id: Some(&device.user_id),
        two_factor_device_token: remembered.or(trusted_device),
        ..AuthenticateOptions::default()
    };
    match authenticate_with_signing_key(ctx.client, ctx.rng, &key.public, &key.secret, &options) {
        Ok(mut own) => {
            own.two_factor_device_token = own
                .two_factor_device_token
                .or(authed.two_factor_device_token);
            Ok(own)
        }
        // Only a removal since then explains that.
        Err(err) if is_unknown_sign_in_key(&err) => {
            let _ = logout_session(ctx.client);
            Err(OwnDeviceFault::Unregistered.into())
        }
        Err(_) => Ok(authed),
    }
}

impl WasmSyncRuntime {
    pub(crate) fn exclusive_tape_deadline_ms(
        &self,
        pick: fn(&TapeRun) -> Option<u64>,
    ) -> Option<u64> {
        self.driver.ops().find_map(|op| {
            let PendingHttpOp::RemoteWorkflow(wf) = op.inner() else {
                return None;
            };
            let RemoteWorkflowOpState::Tape(st) = wf.as_ref() else {
                return None;
            };
            (st.slot == TapeSlot::Exclusive).then_some(pick(&st.run))?
        })
    }

    fn take_exclusive_tape_with_deadline(
        &mut self,
        expired_at_ms: Option<u64>,
        pick: fn(&TapeRun) -> Option<u64>,
    ) -> Option<Box<TapeWorkflowOpState>> {
        let op = self.take_http_op_where(|op| {
            let PendingHttpOp::RemoteWorkflow(wf) = op.inner() else {
                return false;
            };
            let RemoteWorkflowOpState::Tape(st) = wf.as_ref() else {
                return false;
            };
            st.slot == TapeSlot::Exclusive
                && pick(&st.run).is_some_and(|d| expired_at_ms.is_none_or(|now| d <= now))
        })?;
        match op.into_inner() {
            PendingHttpOp::RemoteWorkflow(wf) => match *wf {
                RemoteWorkflowOpState::Tape(st) => Some(st),
                _ => None,
            },
            _ => None,
        }
    }

    fn settle_interrupted_exclusive_tape<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        st: TapeWorkflowOpState,
        reason: &str,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let workflow_id = st.workflow_id;
        let delivered = self.deliver_tape_workflow(
            host,
            st,
            Err(PortError::Network(reason.to_owned())),
            effects,
        );
        if delivered.is_some() {
            return delivered;
        }
        // Defense in depth: never leave a follow-up HTTP request queued after interruption.
        self.take_http_op_where(|op| {
            matches!(op.inner(), PendingHttpOp::RemoteWorkflow(wf) if wf.workflow_id() == workflow_id)
        })
        .and_then(|op| cancel_workflow(host, op, CancelReason::Stopped, effects))
    }

    pub(crate) fn expire_exclusive_tape<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        pick: fn(&TapeRun) -> Option<u64>,
        reason: &str,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let st = self.take_exclusive_tape_with_deadline(Some(host.now_ms()), pick)?;
        self.settle_interrupted_exclusive_tape(host, *st, reason, effects)
    }

    pub(crate) fn settle_exclusive_tape_for_offline<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        pick: fn(&TapeRun) -> Option<u64>,
        effects: &mut Vec<HostEffect>,
    ) {
        if let Some(st) = self.take_exclusive_tape_with_deadline(None, pick)
            && let Some(result) =
                self.settle_interrupted_exclusive_tape(host, *st, "device is offline", effects)
        {
            self.cancelled_workflow_results.push(result);
        }
    }

    /// Deadline of an in-flight foreground `Login` waiting on inline enrollment.
    pub(crate) fn login_enrollment_deadline_ms(&self) -> Option<u64> {
        self.exclusive_tape_deadline_ms(|run| run.enrollment_deadline_ms)
    }

    /// Settles an already-authenticated foreground `Login` whose inline enrollment
    /// exceeded [`LOGIN_ENROLLMENT_TIMEOUT_MS`], returning the verified session and
    /// arming [`crate::auth::enrollment_retry::EnrollmentRetry`].
    pub(crate) fn expire_stalled_login_enrollment<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        self.expire_exclusive_tape(
            host,
            |run| run.enrollment_deadline_ms,
            "device enrollment timed out",
            effects,
        )
    }

    /// Settles an already-authenticated foreground `Login` when going offline so the
    /// verified session stands and [`crate::auth::enrollment_retry::EnrollmentRetry`] resumes when online.
    pub(crate) fn settle_logins_for_offline<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        effects: &mut Vec<HostEffect>,
    ) {
        self.settle_exclusive_tape_for_offline(host, |run| run.enrollment_deadline_ms, effects);
    }
}

#[cfg(test)]
#[path = "tests_sign_in_enrollment.rs"]
pub(crate) mod tests;
