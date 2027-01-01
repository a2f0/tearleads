//! Organization read-model v6 feed reconciler (`GET /organizations/{id}/read-model`)
//! and transactional persistence via [`tearleads_client::repos::org_read_model`].

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::org_read_model::{
    ApplyOrgReadModelOutcome, OrgContainerGrantRow, OrgDirectoryUserRow, OrgGroupMemberRow,
    OrgGroupRow, OrgGroupVerifiedState, OrgPresentationProjection, OrgReadModelMode,
    OrgReadModelStateRow, ReplacedGroupMembership, apply_org_read_model_response,
    has_org_presentation_denial, load_applied_org_read_model_cursor, load_org_read_model_state,
    purge_org_access_projection, purge_org_read_model_projection, record_org_presentation_denials,
};

use super::org_read_model_apply::build_apply_input;
pub use super::org_read_model_apply::{
    apply_committed_read_model_delta, apply_provisioned_read_model_snapshot,
    load_org_read_model_snapshot,
};
use super::org_read_model_machine::{
    ReconcileEvent, ReconcileState, ReconcileStep, RecoveryBudget, transition_reconcile,
};
pub use super::org_read_model_parse::{OrgReadModelPageWire, parse_org_read_model_page};
use super::wire::push_query_param;
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, validate_path_segment};

/// Wire format version enforced by the organization read-model reconciler.
pub const ORGANIZATION_READ_MODEL_WIRE_VERSION: u64 = 6;
/// Error code certifying the requester lacks presentation access to the org.
pub const ORGANIZATION_PRESENTATION_ACCESS_DENIED_CODE: &str =
    "organization_presentation_access_denied";
/// Error code certifying a supplied read-model cursor is no longer valid.
pub const ORGANIZATION_READ_MODEL_CURSOR_INVALID_CODE: &str =
    "organization_read_model_cursor_invalid";

const MAX_READ_MODEL_PAGES: usize = 100;

/// Materialized local read-model snapshot for one organization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgReadModelSnapshot {
    /// Shared header row (`organization_read_model_state`).
    pub state: OrgReadModelStateRow,
    /// Ordered directory users.
    pub directory_users: Vec<OrgDirectoryUserRow>,
    /// Ordered group catalog rows.
    pub groups: Vec<OrgGroupRow>,
    /// Ordered group membership edges across all groups.
    pub group_members: Vec<OrgGroupMemberRow>,
    /// Ordered container grants.
    pub grants: Vec<OrgContainerGrantRow>,
}

/// Terminal outcome of [`reconcile_organization_read_model`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrgReadModelReconcileOutcome {
    /// Read model reconciled cleanly through the latest server cursor.
    Reconciled {
        /// Number of feed pages fetched and applied in this pass.
        pages_applied: usize,
        /// Final authoritative local projection.
        snapshot: Box<OrgReadModelSnapshot>,
    },
    /// Server positively denied access (`403`/`404` with
    /// `organization_presentation_access_denied`); durable denial recorded and
    /// requester-scoped projection purged.
    AccessDenied,
}

/// Parsed, semantically validated v6 read-model page ready for transactional apply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedOrgReadModelPage {
    /// Target organization identifier.
    pub organization_id: String,
    /// `Snapshot` vs `Delta`.
    pub mode: OrgReadModelMode,
    /// Whether additional pages follow this one.
    pub has_more: bool,
    /// Next server cursor.
    pub next_cursor: String,
    /// Whether the requester is an organization admin.
    pub is_org_admin: bool,
    /// Optional profile document ID from the directory lane (`Some(opt)` when directory present).
    pub profile_document_id: Option<Option<String>>,
    /// Optional directory users lane.
    pub directory_users: Option<Vec<OrgDirectoryUserRow>>,
    /// Optional reserved Members group ID from the groups lane.
    pub member_group_id: Option<String>,
    /// Optional groups catalog lane.
    pub groups: Option<Vec<OrgGroupRow>>,
    /// Replaced group memberships carried in the `groupMemberships` lane.
    pub replaced_memberships: Vec<ReplacedGroupMembership>,
    /// Deleted group IDs carried in the `groupMemberships` lane.
    pub deleted_group_ids: Vec<String>,
    /// Optional container grants lane.
    pub grants: Option<Vec<OrgContainerGrantRow>>,
    /// Optional organization policy head from the `organizationPolicy` lane.
    pub organization_policy: Option<OrgGroupVerifiedState>,
}

/// Next step produced by [`OrgReadModelReconciler`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrgReadModelStep {
    /// Issue an authenticated `GET` against `path_and_query` and feed the
    /// response back via [`OrgReadModelReconciler::apply_page_result`].
    FetchPage {
        /// Canonical API path and query string (`/organizations/{id}/read-model...`).
        path_and_query: String,
    },
    /// Reconciliation reached a terminal outcome.
    Complete(OrgReadModelReconcileOutcome),
}

/// Step-driven per-page state machine backing [`reconcile_organization_read_model`]
/// so Sans-I/O runtimes (`tearleads-engine-wasm`) can fetch one page at a time
/// without replaying previously committed SQLite pages.
#[derive(Debug, Clone)]
pub struct OrgReadModelReconciler {
    organization_id: String,
    requester_user_id: String,
    state: ReconcileState,
    pages_fetched: usize,
}

impl OrgReadModelReconciler {
    /// Validates `organization_id`, loads any persisted cursor/denial state,
    /// and prepares the initial read-model page request.
    ///
    /// # Errors
    /// Returns [`SyncError`] on invalid `organization_id` or storage failure.
    pub fn start<S: StoragePort + ?Sized>(
        storage: &mut S,
        organization_id: &str,
        requester_user_id: &str,
    ) -> Result<Self, SyncError> {
        validate_path_segment(organization_id, "organizationId")?;
        let started_denied = has_org_presentation_denial(
            storage,
            organization_id,
            requester_user_id,
            OrgPresentationProjection::ReadModel,
        )?;
        let initial_cursor = if started_denied {
            None
        } else {
            load_applied_org_read_model_cursor(storage, organization_id, requester_user_id)?
        };
        let expected_local_cursor = if started_denied {
            load_org_read_model_state(storage, organization_id)?.map(|s| s.cursor)
        } else {
            initial_cursor.clone()
        };
        Ok(Self {
            organization_id: organization_id.to_owned(),
            requester_user_id: requester_user_id.to_owned(),
            state: ReconcileState {
                request_cursor: initial_cursor,
                expected_local_cursor,
                recovery: RecoveryBudget::Full,
                stale_retries: 0,
                pages_applied: 0,
            },
            pages_fetched: 0,
        })
    }

    /// Returns the authenticated `GET` path-and-query string for the next page.
    #[must_use]
    pub fn next_request_path(&self) -> String {
        let mut path = format!("/organizations/{}/read-model", self.organization_id);
        if let Some(c) = self.state.request_cursor.as_deref() {
            push_query_param(&mut path, "cursor", c);
        }
        path
    }

    /// Applies one fetched page outcome (`Ok(json)` or HTTP `Err(sync_error)`),
    /// persisting changes transactionally and returning either the next page
    /// path or the terminal [`OrgReadModelReconcileOutcome`].
    ///
    /// # Errors
    /// Returns [`SyncError`] on non-recoverable HTTP/protocol/storage failure
    /// or when pagination exceeds `MAX_READ_MODEL_PAGES`.
    pub fn apply_page_result<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        page_result: Result<Value, SyncError>,
        now_iso: &str,
    ) -> Result<OrgReadModelStep, SyncError> {
        self.pages_fetched += 1;
        let resp = match page_result {
            Ok(v) => v,
            Err(err) if is_presentation_access_denied(&err) => {
                record_org_presentation_denials(
                    storage,
                    &self.organization_id,
                    &self.requester_user_id,
                    &[
                        OrgPresentationProjection::ReadModel,
                        OrgPresentationProjection::Usage,
                    ],
                    now_iso,
                )?;
                purge_org_access_projection(
                    storage,
                    &self.organization_id,
                    &self.requester_user_id,
                )?;
                return Ok(OrgReadModelStep::Complete(
                    OrgReadModelReconcileOutcome::AccessDenied,
                ));
            }
            Err(err) if is_invalid_cursor_error(&err) => {
                match transition_reconcile(self.state.clone(), ReconcileEvent::InvalidCursor(err))?
                {
                    ReconcileStep::Continue(next) => {
                        self.state = next;
                        return self.check_budget_and_continue();
                    }
                    ReconcileStep::PurgeAndContinue(_) | ReconcileStep::Complete { .. } => {
                        return Err(SyncError::protocol(
                            "unexpected reconcile transition on invalid cursor",
                        ));
                    }
                }
            }
            Err(err) => return Err(err),
        };

        let page = parse_org_read_model_page(&resp, &self.organization_id)?;
        if page.has_more
            && Some(page.next_cursor.as_str()) == self.state.expected_local_cursor.as_deref()
        {
            return Err(SyncError::protocol(
                "organization read-model page did not advance its cursor",
            ));
        }

        let apply_input = build_apply_input(
            storage,
            &page,
            &self.requester_user_id,
            self.state.expected_local_cursor.clone(),
            now_iso,
        )?;
        let event = match apply_org_read_model_response(storage, &apply_input) {
            Ok(ApplyOrgReadModelOutcome::Stale) => ReconcileEvent::Stale {
                refreshed_cursor: load_org_read_model_state(storage, &self.organization_id)?
                    .map(|s| s.cursor),
            },
            Ok(ApplyOrgReadModelOutcome::Applied | ApplyOrgReadModelOutcome::AlreadyApplied) => {
                ReconcileEvent::Applied {
                    refreshed_cursor: load_org_read_model_state(storage, &self.organization_id)?
                        .map(|s| s.cursor),
                    next_cursor: page.next_cursor,
                    has_more: page.has_more,
                }
            }
            Err(err @ RepoError::CorruptRow(_)) => ReconcileEvent::BindingCorruption(err),
            Err(err) => return Err(SyncError::Repo(err)),
        };
        match transition_reconcile(self.state.clone(), event)? {
            ReconcileStep::Continue(next) => {
                self.state = next;
                self.check_budget_and_continue()
            }
            ReconcileStep::PurgeAndContinue(next) => {
                purge_org_read_model_projection(storage, &self.organization_id)?;
                self.state = next;
                self.check_budget_and_continue()
            }
            ReconcileStep::Complete { pages_applied } => {
                let snapshot = load_org_read_model_snapshot(storage, &self.organization_id)?;
                Ok(OrgReadModelStep::Complete(
                    OrgReadModelReconcileOutcome::Reconciled {
                        pages_applied,
                        snapshot: Box::new(snapshot),
                    },
                ))
            }
        }
    }

    fn check_budget_and_continue(&self) -> Result<OrgReadModelStep, SyncError> {
        if self.pages_fetched >= MAX_READ_MODEL_PAGES {
            return Err(SyncError::protocol(
                "organization read-model reconciliation exceeded page limit",
            ));
        }
        Ok(OrgReadModelStep::FetchPage {
            path_and_query: self.next_request_path(),
        })
    }
}

/// Reconciles an organization's v6 read model against
/// `GET /organizations/{organization_id}/read-model` via [`OrgReadModelReconciler`].
///
/// Handles durable presentation-denial recording (`403`/`404`), invalid-cursor
/// snapshot fallback (`400`), binding-corruption recovery, and page limits.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP/protocol failure, or storage error.
pub fn reconcile_organization_read_model<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    requester_user_id: &str,
    now_iso: &str,
) -> Result<OrgReadModelReconcileOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut reconciler =
        OrgReadModelReconciler::start(storage, organization_id, requester_user_id)?;
    let mut path = reconciler.next_request_path();
    loop {
        let page_result = client.get_json(&path, true);
        match reconciler.apply_page_result(storage, page_result, now_iso)? {
            OrgReadModelStep::FetchPage { path_and_query } => path = path_and_query,
            OrgReadModelStep::Complete(outcome) => return Ok(outcome),
        }
    }
}

pub(crate) fn is_presentation_access_denied(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http)
            if matches!(http.status, 403 | 404)
                && http.code.as_deref() == Some(ORGANIZATION_PRESENTATION_ACCESS_DENIED_CODE)
    )
}

fn is_invalid_cursor_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http)
            if http.status == 400
                && http.code.as_deref() == Some(ORGANIZATION_READ_MODEL_CURSOR_INVALID_CODE)
    )
}
