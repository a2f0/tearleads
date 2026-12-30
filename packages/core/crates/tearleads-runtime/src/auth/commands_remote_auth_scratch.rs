//! Transactional in-memory auth pairing/session scratch for `WasmSyncRuntime`.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::auth::PrimedBootstrapProjections;
use tearleads_engine::auth::device_pairing::{DevicePairingCandidate, InitiatorPairingSession};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::AuthenticatedSession;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::http::SessionContext;
use tearleads_engine::sync::session_root::accept_served_root;
use zeroize::Zeroizing;

use crate::auth::commands_remote_auth_enroll::SignInEnrollment;
use crate::auth::commands_remote_auth_removal::RemovalRotationOutcome;
use crate::auth::enrollment_retry::EnrollmentRetryEvent;
use crate::auth::session_renewal::SessionEvent;
use crate::host_bridge::EngineHostCallbacks;
use crate::org::personal_org_rotation_retry::PersonalOrgRotationEvent;
use crate::sync::sync_runtime::WasmSyncRuntime;

pub(crate) const MAX_ACTIVE_PAIRINGS: usize = 8;

/// Closed state transition for the runtime auth session produced by a
/// `remoteAuthWorkflow` execution (making simultaneous install + clear
/// unrepresentable).
pub(crate) enum AuthSessionTransition {
    Unchanged,
    Install {
        session: Box<SessionContext>,
        /// Lets the engine renew this session without a two-factor code.
        two_factor_device_token: Option<Zeroizing<String>>,
    },
    Clear,
}

impl AuthSessionTransition {
    /// Installs a finished sign-in, keeping the trusted-device token the server
    /// issued or else the one the sign-in `presented`.
    pub(crate) fn install(authed: &AuthenticatedSession, presented: Option<&str>) -> Self {
        Self::Install {
            session: Box::new(authed.session.clone()),
            two_factor_device_token: authed
                .two_factor_device_token
                .as_deref()
                .or(presented)
                .map(|token| Zeroizing::new(token.to_owned())),
        }
    }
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
    pub(crate) initiator_pairings: PairingScratch<InitiatorPairingSession>,
    pub(crate) inspected_pairings: PairingScratch<DevicePairingCandidate>,
    pub(crate) session_transition: AuthSessionTransition,
    pub(crate) authenticated_root: Option<(String, String, String)>,
    pub(crate) primed_bootstrap: Option<(String, PrimedBootstrapProjections)>,
    /// The user whose device was stored here, if a recovery found that it was removed.
    pub(crate) removed_for: Option<String>,
    /// Whether the server has opened a session, which ends the one held here.
    pub(crate) has_signed_in: bool,
    /// How the enrollment ended that belongs to a sign-in with the root key.
    pub(crate) enrollment: SignInEnrollment,
    /// How the inline personal-org rotation of `RemoveDevice` ended.
    pub(crate) personal_org_rotation: RemovalRotationOutcome,
}

/// Copy of the active pairings that commits only those a workflow changed, so
/// that two overlapping pairing workflows keep each other's entries.
pub(crate) struct PairingScratch<V> {
    entries: StringMap<V>,
    changed: StringSet,
}

impl<V: Clone> PairingScratch<V> {
    fn copy(live: Option<&StringMap<V>>) -> Self {
        Self {
            entries: live.cloned().unwrap_or_else(StringMap::new),
            changed: StringSet::new(),
        }
    }

    pub(crate) fn get(&self, pairing_id: &str) -> Option<&V> {
        self.entries.get(pairing_id)
    }

    pub(crate) fn get_mut(&mut self, pairing_id: &str) -> Option<&mut V> {
        let entry = self.entries.get_mut(pairing_id)?;
        self.changed.insert(pairing_id.to_owned());
        Some(entry)
    }

    pub(crate) fn insert(&mut self, pairing_id: String, pairing: V) {
        self.changed.insert(pairing_id.clone());
        self.entries.insert(pairing_id, pairing);
    }

    pub(crate) fn remove(&mut self, pairing_id: &str) {
        self.changed.insert(pairing_id.to_owned());
        self.entries.remove(pairing_id);
    }

    fn commit_to(mut self, live: &mut StringMap<V>) {
        for pairing_id in self.changed {
            match self.entries.remove(&pairing_id) {
                Some(pairing) => insert_bounded(live, pairing_id, pairing),
                None => {
                    live.remove(&pairing_id);
                }
            }
        }
    }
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
            initiator_pairings: PairingScratch::copy(
                copy_pairings.then_some(&rt.initiator_pairings),
            ),
            inspected_pairings: PairingScratch::copy(
                copy_pairings.then_some(&rt.inspected_pairings),
            ),
            session_transition: AuthSessionTransition::Unchanged,
            authenticated_root: None,
            primed_bootstrap: None,
            removed_for: None,
            has_signed_in: false,
            enrollment: SignInEnrollment::Settled,
            personal_org_rotation: RemovalRotationOutcome::Unchanged,
        }
    }

    /// Whether a sign-in with the root key left this install without its device.
    pub(crate) const fn lacks_enrollment(&self) -> bool {
        !matches!(self.enrollment, SignInEnrollment::Settled)
    }

    /// Decides which root the answer to a sign-in names to the page: the one
    /// this install has verified, or none yet. The served root is kept for
    /// verification, unless a verified one is known already.
    pub(crate) fn accept_root<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        authed: &AuthenticatedSession,
        now_iso: &str,
    ) -> Result<Option<String>, SyncError> {
        let (Some(organization_id), Some(served_root_id)) =
            (&authed.organization_id, &authed.root_container_id)
        else {
            return Ok(None);
        };
        let user_id = &authed.session.user_id;
        let known = accept_served_root(
            storage,
            api_origin,
            user_id,
            organization_id,
            served_root_id,
            now_iso,
        )?;
        self.authenticated_root = Some((
            user_id.clone(),
            organization_id.clone(),
            known.clone().unwrap_or_else(|| served_root_id.clone()),
        ));
        Ok(known)
    }

    pub(crate) fn commit_to_runtime(
        mut self,
        rt: &mut WasmSyncRuntime,
        now_ms: u64,
    ) -> SessionInstallOutcome {
        if matches!(self.session_transition, AuthSessionTransition::Clear) {
            rt.finalize_remote_logout();
            return SessionInstallOutcome::NotRequested;
        }
        self.initiator_pairings
            .commit_to(&mut rt.initiator_pairings);
        self.inspected_pairings
            .commit_to(&mut rt.inspected_pairings);
        if let Some(binding) = self.authenticated_root {
            rt.session_root_binding = Some(binding);
            rt.rejected_reconcile_targets.clear();
            rt.attempted_root_proof_backfills.get_mut().clear();
            rt.unsettled_deletion_orgs.clear();
            rt.pending_deleted_create_widening.clear();
            let _ = rt.clear_adoption_retry_backoff();
            // The root named now waits to be verified.
            rt.request_local_intents_replay();
        }
        if let Some(primed) = self.primed_bootstrap {
            rt.primed_bootstrap = Some(primed);
        }
        match self.personal_org_rotation {
            RemovalRotationOutcome::Unchanged => {}
            mut outcome => {
                if let RemovalRotationOutcome::Open { now_ms: at, .. } = &mut outcome {
                    *at = now_ms;
                }
                rt.personal_org_rotation
                    .apply(PersonalOrgRotationEvent::RemovalFinished(outcome));
                rt.note_shared_org_rotation_wanted(None, now_ms);
            }
        }
        match self.session_transition {
            AuthSessionTransition::Install {
                session,
                two_factor_device_token,
            } => {
                if rt.engine.lifecycle() != SyncEngineLifecycle::Active {
                    return SessionInstallOutcome::Skipped {
                        reason: "sync_engine_not_active",
                    };
                }
                rt.session_renewal
                    .trust_device(&session.user_id, two_factor_device_token);
                if let SignInEnrollment::Open { now_ms: at, .. } = &mut self.enrollment {
                    *at = now_ms;
                }
                rt.enrollment_retry
                    .apply(EnrollmentRetryEvent::SignedIn(self.enrollment));
                if rt.engine.config().user_id != session.user_id {
                    if let Some(ticket) = session.login_ws_ticket {
                        rt.pending_login_ws_ticket = Some((session.user_id, session.token, ticket));
                    }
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

impl WasmSyncRuntime {
    /// Stops using the held session if a workflow has failed after it signed in: the server
    /// ended that session, and none has taken its place.
    pub(crate) fn end_old_session<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        auth: Option<&AuthRuntimeScratch>,
    ) {
        if auth.is_some_and(|auth| auth.has_signed_in) {
            self.end_enrollment_retry();
            if self.engine.session().is_some() {
                let now_ms = host.now_ms();
                self.session_renewal.apply(SessionEvent::Refused { now_ms });
            }
        }
    }
}

fn insert_bounded<V>(map: &mut StringMap<V>, key: String, value: V) {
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
