//! Which sync HTTP operations [`WasmSyncRuntime`] may run together: maps each
//! operation to a class of [`tearleads_client::sync::http_slots`] and asks that
//! state machine before starting one.

use tearleads_client::sync::http_slots::{
    BackgroundPass, HttpSlotClass, HttpSlotRefusal, HttpSlotUse, SessionGate,
};
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;

use crate::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::commands_remote_org::OrgWorkflowSpec;
#[cfg(feature = "billing")]
use crate::commands_remote_org_billing::OrgBillingOp;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::remote_tape::{RemoteTapeSpec, RemoteWorkflowOpState};
use crate::session_renewal::SessionStanding;
use crate::sync_effects::PendingHttpOp;
use crate::sync_memberships::load_org_pauses_from_storage;
use crate::sync_runtime::WasmSyncRuntime;

/// Read-model key of the caller's membership list, which like an organization's
/// read model must not be read twice at once: the older answer could land last.
pub(crate) const MEMBERSHIPS_READ_MODEL: &str = "organization-memberships";

impl RemoteTapeSpec {
    /// Class of a workflow that replays its recorded requests. A replayed read
    /// runs beside other work only if it sends a single request, which leaves no
    /// later step for that work to change.
    pub(crate) fn slot_class(&self) -> HttpSlotClass {
        let single_request_read = match self {
            Self::AuthWorkflow(spec) => {
                if matches!(**spec, AuthWorkflowSpec::Logout) {
                    return HttpSlotClass::Logout;
                }
                matches!(
                    **spec,
                    AuthWorkflowSpec::ListSessions | AuthWorkflowSpec::TwoFactorStatus
                )
            }
            Self::OrgWorkflow(spec) => matches!(
                **spec,
                OrgWorkflowSpec::SyncDataUsage { .. }
                    | OrgWorkflowSpec::ListPendingBlobDeletions { .. }
                    | OrgWorkflowSpec::ListUserOrganizations
            ),
            #[cfg(feature = "billing")]
            Self::BillingWorkflow(spec) => matches!(
                spec.action,
                OrgBillingOp::GetStatus
                    | OrgBillingOp::GetHistory
                    | OrgBillingOp::GetManagementUrl
                    | OrgBillingOp::CheckNativeEligibility { .. }
                    | OrgBillingOp::GetStripeOptions
            ),
            #[cfg(feature = "billing")]
            Self::RootBillingAdmin(_) => false,
            Self::ContainerMutation(_) | Self::ContainerDeletePurge(_) | Self::RootAdmin(_) => {
                false
            }
        };
        if single_request_read {
            HttpSlotClass::ForegroundConcurrent
        } else {
            HttpSlotClass::ForegroundExclusive
        }
    }

    pub(crate) fn read_model_key(&self) -> Option<&str> {
        match self {
            Self::OrgWorkflow(spec) if matches!(**spec, OrgWorkflowSpec::ListUserOrganizations) => {
                Some(MEMBERSHIPS_READ_MODEL)
            }
            _ => None,
        }
    }
}

impl RemoteWorkflowOpState {
    fn slot_use(&self) -> HttpSlotUse<'_> {
        let (class, read_model_organization) = match self {
            Self::Tape(st) => (st.slot, st.spec.read_model_key()),
            Self::OrgReadModel(st) => (
                if st.background {
                    HttpSlotClass::Background(BackgroundPass::Other)
                } else {
                    HttpSlotClass::ForegroundConcurrent
                },
                Some(st.organization_id.as_str()),
            ),
            Self::VerifyDocumentHistory(_) | Self::VerifiedRead(_) => {
                (HttpSlotClass::ForegroundConcurrent, None)
            }
            // Queues recovered files as it goes, which attachment sync and a
            // local-intent replay also read.
            Self::RecoverDetachedAttachments(_) => (HttpSlotClass::ForegroundExclusive, None),
        };
        HttpSlotUse {
            class,
            read_model_organization,
        }
    }
}

impl PendingHttpOp {
    pub(crate) fn slot_use(&self) -> HttpSlotUse<'_> {
        let (class, read_model_organization) = match self {
            Self::IntentReplay(_) => (
                HttpSlotClass::Background(BackgroundPass::IntentReplay),
                None,
            ),
            Self::ParentLanePage(_) | Self::DocumentLanePage(_) => {
                (HttpSlotClass::Background(BackgroundPass::Discovery), None)
            }
            Self::MintWsTicket { .. } | Self::DocumentSync(_) | Self::AttachmentSync(_) => {
                (HttpSlotClass::Background(BackgroundPass::Other), None)
            }
            Self::RefreshOrganizationMemberships { .. } => (
                HttpSlotClass::Background(BackgroundPass::Other),
                Some(MEMBERSHIPS_READ_MODEL),
            ),
            Self::DocumentPullPage(_)
            | Self::PurgeProofFetch(_)
            | Self::ContainerProjectionsQuery(_)
            | Self::DocumentAttachmentsList(_) => (HttpSlotClass::ForegroundConcurrent, None),
            Self::RemoteWorkflow(op) => return op.slot_use(),
            Self::Logout { .. } => (HttpSlotClass::Logout, None),
        };
        HttpSlotUse {
            class,
            read_model_organization,
        }
    }

    /// ID by which a foreground caller waits for this operation.
    pub(crate) fn foreground_workflow_id(&self) -> Option<u64> {
        if !matches!(
            self.slot_use().class,
            HttpSlotClass::ForegroundConcurrent | HttpSlotClass::ForegroundExclusive
        ) {
            return None;
        }
        Some(match self {
            Self::RemoteWorkflow(op) => op.workflow_id(),
            Self::ContainerProjectionsQuery(op) => op.workflow_request_id,
            other => other.request_id(),
        })
    }

    /// Whether this foreground read was sent for a user other than `current`.
    /// Other operations check their own user while they finish.
    pub(crate) fn reads_for_another_user(&self, current: Option<&str>) -> bool {
        let reader = match self {
            Self::DocumentPullPage(op) => &op.session_user_id,
            Self::PurgeProofFetch(op) => &op.session_user_id,
            Self::ContainerProjectionsQuery(op) => &op.session_user_id,
            Self::DocumentAttachmentsList(op) => &op.session_user_id,
            _ => return false,
        };
        reader.as_deref() != current
    }

    /// Whether the operation stops when the session it was sent under is refused.
    /// A workflow that runs alone may be the sign-in that replaces it.
    pub(crate) fn needs_usable_session(&self) -> bool {
        matches!(
            self.slot_use().class,
            HttpSlotClass::Background(_) | HttpSlotClass::ForegroundConcurrent
        )
    }

    /// Whether finishing this foreground read writes rows that a replayed
    /// workflow reads again at each of its steps.
    pub(crate) fn commits_local_rows(&self) -> bool {
        matches!(self, Self::RemoteWorkflow(op) if !op.is_background())
    }
}

/// Read-only foreground slot of an operation that reconciles no read model.
pub(crate) const FOREGROUND_READ: HttpSlotUse<'static> = HttpSlotUse {
    class: HttpSlotClass::ForegroundConcurrent,
    read_model_organization: None,
};

/// Slot of a workflow that must run alone.
pub(crate) const EXCLUSIVE_WORKFLOW: HttpSlotUse<'static> = HttpSlotUse {
    class: HttpSlotClass::ForegroundExclusive,
    read_model_organization: None,
};

impl WasmSyncRuntime {
    pub(crate) const fn session_gate(&self) -> SessionGate {
        match self.session_renewal.standing() {
            SessionStanding::Usable { .. } => SessionGate::Usable,
            SessionStanding::Due { .. } | SessionStanding::Renewing { .. } => {
                SessionGate::RenewalPending
            }
            SessionStanding::HostSignInRequired => SessionGate::SignInRequired,
        }
    }

    /// Whether a background pass may start. `read_model` names the read model it
    /// reconciles, if any.
    pub(crate) fn admits_background(
        &self,
        pass: BackgroundPass,
        read_model: Option<&str>,
        now_ms: u64,
    ) -> bool {
        !self.driver.has_released_response()
            && self.admits(
                HttpSlotUse {
                    class: HttpSlotClass::Background(pass),
                    read_model_organization: read_model,
                },
                now_ms,
            )
    }

    /// Whether an authenticated operation may start, without asking for it.
    pub(crate) fn admits(&self, slot: HttpSlotUse<'_>, now_ms: u64) -> bool {
        self.driver
            .admit_slot(slot, true, self.session_gate(), now_ms)
            .is_ok()
    }

    /// Whether a foreground read could start now, for status reports.
    pub(crate) fn can_start_foreground_concurrent(&self) -> bool {
        self.can_start_authenticated(FOREGROUND_READ)
    }

    /// Whether an exclusive workflow could start now, for status reports.
    pub(crate) fn can_start_exclusive(&self) -> bool {
        self.can_start_authenticated(EXCLUSIVE_WORKFLOW)
    }

    fn can_start_authenticated(&self, slot: HttpSlotUse<'_>) -> bool {
        self.engine.lifecycle() == SyncEngineLifecycle::Active
            && self.engine.session().is_some()
            && self.admits(slot, self.driver.last_now_ms())
    }

    /// Asks for a foreground slot. A refused exclusive workflow holds new work
    /// back until it gets its turn or stops asking.
    pub(crate) fn take_foreground_slot(
        &mut self,
        slot: HttpSlotUse<'_>,
        authenticated: bool,
        now_ms: u64,
    ) -> Result<(), (&'static str, String)> {
        let gate = self.session_gate();
        self.driver
            .request_slot(slot, authenticated, gate, now_ms)
            .map_err(|refusal| {
                let message = match refusal {
                    HttpSlotRefusal::Session => "the session is being renewed",
                    _ => "another sync HTTP operation is already in flight",
                };
                ("sync_http_busy", message.to_owned())
            })
    }

    /// Checks that a foreground read may use the session, and loads the sync
    /// pauses that decide which documents and containers it may touch.
    pub(crate) fn ensure_read_session<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
    ) -> Result<(), (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(crate::cmd_errors::sync_err)?;
        if self.engine.session().is_none() {
            return Err((
                "sync_unauthenticated",
                "sync session is required before starting HTTP workflows".to_owned(),
            ));
        }
        self.ensure_no_pending_renewal()?;
        if matches!(
            self.engine.pause_read_state(),
            OrganizationSyncPauseRead::Unread
        ) {
            let mut storage = HostStoragePort::new(host);
            load_org_pauses_from_storage(&mut storage, &mut self.engine);
        }
        Ok(())
    }

    pub(crate) fn take_read_slot<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
    ) -> Result<(), (&'static str, String)> {
        self.ensure_read_session(host)?;
        self.take_foreground_slot(FOREGROUND_READ, true, host.now_ms())
    }

    pub(crate) fn session_user_id(&self) -> Option<String> {
        self.engine.session().map(|s| s.user_id.clone())
    }
}
