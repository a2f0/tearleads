//! Checks pending leave requests in the background, after an organization's
//! directory was read. The directory shows a request only once this found it
//! genuine, so a server cannot make one up.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::repos::leave_request_checks::{
    list_organizations_with_unchecked_leave_requests, load_verified_leave_request,
};
use tearleads_client::sync::http_slots::BackgroundPass;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::leave_request_check::check_pending_leave_requests;
use tearleads_engine::admin::org_grants::OrganizationRosterUser;
use tearleads_engine::admin::org_leave::OrganizationLeaveRequest;
use tearleads_engine::json_obj;
use tearleads_engine::sync::SyncError;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::org::commands_organization_check::{
    CheckClient, CheckReport, OrganizationCheck, OrganizationCheckRun,
};
use crate::remote::remote_tape::push_invalidation_effect;
use crate::sync::sync_runtime::WasmSyncRuntime;

/// Encodes a direct roster-update response while keeping `leaveRequest` only
/// when it matches a current genuine check in `organization_leave_request_checks`,
/// so roster mutations never leak an unverified server-supplied leave request.
#[inline(never)]
pub(crate) fn encode_verified_roster_user<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    organization_id: &str,
    u: &OrganizationRosterUser,
) -> Result<Value, SyncError> {
    let leave_request = match &u.leave_request {
        Some(req) => load_verified_leave_request(storage, organization_id, &u.user_id)?
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|val| OrganizationLeaveRequest::from_json(&val).ok())
            .filter(|stored| stored == req)
            .map(|stored| stored.to_json()),
        None => None,
    };
    Ok(json_obj! {
        "userId": &u.user_id,
        "status": &u.status,
        "isPersonalOrganizationOwner": u.is_personal_organization_owner,
        "isSelf": u.is_self,
        "twoFactorRequired": u.two_factor_required,
        "signingKeyFingerprint": &u.signing_key_fingerprint,
        "encapsulationKeyFingerprint": &u.encapsulation_key_fingerprint,
        "profileDocumentId": &u.profile_document_id,
        "leaveRequest": leave_request,
        "createdAt": &u.created_at,
        "joinedAt": &u.joined_at,
        "updatedAt": &u.updated_at,
        "disabledAt": &u.disabled_at,
        "disabledByUserId": &u.disabled_by_user_id,
    })
}

impl WasmSyncRuntime {
    /// Plans what follows from a directory that may have arrived, also with the answer
    /// to a change.
    pub(crate) fn plan_organization_checks<H: EngineHostCallbacks>(&mut self, host: &H) {
        let _ = self.plan_leave_request_checks(host);
        self.checks.group_names.directories_changed();
    }

    /// Plans a check wherever the directory holds a leave request without one. Returns whether
    /// any organization has such a request.
    fn plan_leave_request_checks<H: EngineHostCallbacks>(&mut self, host: &H) -> bool {
        self.checks.leave_trust_epoch = Some(self.trust_epoch());
        let mut storage = HostStoragePort::new(host);
        if let Ok(due) = list_organizations_with_unchecked_leave_requests(&mut storage) {
            let found = !due.is_empty();
            self.checks.leave_requests.extend(due);
            return found;
        }
        false
    }

    /// Starts the checks that are due. One with nothing to check sends nothing.
    pub(crate) fn start_pending_leave_request_checks<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        if self.checks.leave_trust_epoch != Some(self.trust_epoch())
            && self.plan_leave_request_checks(host)
        {
            // A trust checkpoint advanced outside directory sync (e.g., a newer
            // member device chain invalidated a stored check); drop stale UI now.
            push_invalidation_effect(effects, &["org-manager"]);
            self.note_shared_org_rotation_wanted(None, now_ms);
        }
        while self.admits_background(BackgroundPass::Other, None, now_ms) {
            let Some(organization_id) = self.checks.leave_requests.pop_first() else {
                return;
            };
            let check = OrganizationCheck::LeaveRequests;
            self.start_organization_check(host, check, organization_id, now_ms, effects);
        }
    }

    /// Checks what is unchecked, with the answers that `client` has. Moves no trust
    /// checkpoint, and pins nobody.
    pub(crate) fn check_leave_requests<H: EngineHostCallbacks>(
        storage: &mut HostStoragePort<'_, H>,
        client: CheckClient<'_>,
        run: &OrganizationCheckRun,
    ) -> Result<CheckReport, SyncError> {
        let report = check_pending_leave_requests(
            storage,
            &mut AdminHttpClient::from_sync_client(client),
            &run.organization_id,
            &run.now_iso,
        )?;
        let refusals = report.refusal.into_iter();
        Ok(CheckReport {
            settled: report.settled,
            refusals: refusals
                .map(|err| (run.organization_id.clone(), err))
                .collect(),
            ..CheckReport::default()
        })
    }
}
