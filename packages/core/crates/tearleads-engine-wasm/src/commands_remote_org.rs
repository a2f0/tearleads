//! Step-driven remote organization workflow executors (`syncDataUsage`,
//! `listPendingBlobDeletions`, `billing`, `policyJournalRecover`) and compact
//! response encoders.

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_billing::{
    OrganizationBilling, OrganizationBillingStatus, OrganizationBillingSubscriptionSource,
    OrganizationBillingView, OrganizationNativePurchaseEligibility,
    OrganizationNativePurchaseIneligibilityReason, StripePlanChange, cancel_stripe_subscription,
    change_stripe_plan, check_native_purchase_eligibility, claim_native_organization_subscription,
    create_stripe_checkout, create_stripe_checkout_session, get_organization_billing,
    get_organization_billing_history, get_organization_billing_management_url,
    get_stripe_checkout_options, resolve_organization_billing_view, start_organization_trial,
};
use tearleads_engine::admin::org_read_model::{
    OrgReadModelReconcileOutcome, OrgReadModelReconciler, OrgReadModelSnapshot, OrgReadModelStep,
};
use tearleads_engine::admin::org_usage::{
    OrgDataUsageSyncOutcome, OrganizationDataUsage, list_organization_pending_blob_deletions,
    sync_organization_data_usage,
};
use tearleads_engine::admin::policy_journal::{
    JournalRecoveryOutcome, recover_journaled_principal_mutation,
};
use tearleads_engine::sync::SyncError;

pub(crate) use crate::commands_remote_org_local::{
    OrgBillingOp, OrgWorkflowSpec, parse_org_workflow_spec,
};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
use crate::remote_tape::{
    OrgReadModelSyncOpState, RemoteWorkflowOpState, encode_remote_workflow_result,
    encode_sync_error_payload, push_invalidation_effect,
};
use crate::sync_effects::StepHttpPort;
use crate::sync_runtime::WasmSyncRuntime;

impl WasmSyncRuntime {
    pub(crate) fn start_org_read_model_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        organization_id: String,
        requester_user_id: &str,
        now_iso: String,
    ) -> Result<Value, (&'static str, String)> {
        self.ensure_remote_slot(true)?;
        let mut storage = HostStoragePort::new(host);
        let reconciler =
            OrgReadModelReconciler::start(&mut storage, &organization_id, requester_user_id)
                .map_err(|e| ("org_error", e.to_string()))?;
        let path_and_query = reconciler.next_request_path();
        let request = self
            .capture_admin_get(host.now_ms(), &path_and_query)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let workflow_id = self.driver.alloc_request_id();
        let session_user_id = self.engine.session().map(|s| s.user_id.clone());
        let op = RemoteWorkflowOpState::OrgReadModel(Box::new(OrgReadModelSyncOpState {
            workflow_id,
            request_id: workflow_id,
            session_user_id,
            organization_id,
            now_iso,
            path_and_query,
            reconciler,
        }));
        Ok(self.emit_remote_http(op, request))
    }

    pub(crate) fn deliver_org_read_model_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut st: OrgReadModelSyncOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        if self.engine.session().map(|s| s.user_id.as_str()) != st.session_user_id.as_deref() {
            return Some(crate::remote_tape::encode_diverged_result(
                "remoteOrgWorkflow",
                "syncReadModel",
                Some(st.workflow_id),
                "org read-model sync aborted because active session user changed mid-flight",
                false,
            ));
        }
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let page_result = self
            .build_step_sync_client(&mut http, &clock)
            .and_then(|sc| {
                AdminHttpClient::from_sync_client(sc).get_json(&st.path_and_query, true)
            });
        match apply_org_read_model_page(host, &mut st, page_result) {
            OrgReadModelPageOutcome::FetchNext(path_and_query) => {
                match self.capture_admin_get(host.now_ms(), &path_and_query) {
                    Ok(next_request) => {
                        st.request_id = self.driver.alloc_request_id();
                        st.path_and_query = path_and_query;
                        self.schedule_remote_http(
                            RemoteWorkflowOpState::OrgReadModel(Box::new(st)),
                            next_request,
                            effects,
                        );
                        None
                    }
                    Err(err) => Some(encode_remote_workflow_result(
                        "remoteOrgWorkflow",
                        "syncReadModel",
                        Some(st.workflow_id),
                        false,
                        encode_sync_error_payload(&err, false),
                    )),
                }
            }
            OrgReadModelPageOutcome::Finished { result, invalidate } => {
                push_invalidation_effect(effects, invalidate);
                Some(result)
            }
        }
    }

    fn capture_admin_get(
        &self,
        now_ms: u64,
        path_and_query: &str,
    ) -> Result<HttpRequest, SyncError> {
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::capture();
        let sync_client = self.build_step_sync_client(&mut http, &clock)?;
        let mut admin = AdminHttpClient::from_sync_client(sync_client);
        let res = admin.get_json(path_and_query, true);
        drop(admin);
        http.take_captured().ok_or_else(|| {
            res.err().unwrap_or_else(|| {
                SyncError::Protocol("failed to capture admin GET HTTP request".to_owned())
            })
        })
    }
}

/// Step outcome for one `syncReadModel` HTTP page delivery.
pub(crate) enum OrgReadModelPageOutcome {
    FetchNext(String),
    Finished {
        result: Value,
        invalidate: &'static [&'static str],
    },
}

/// Applies one fetched page result to an in-flight `OrgReadModelReconciler`.
pub(crate) fn apply_org_read_model_page<H: EngineHostCallbacks>(
    host: &H,
    st: &mut OrgReadModelSyncOpState,
    page_result: Result<Value, SyncError>,
) -> OrgReadModelPageOutcome {
    let mut storage = HostStoragePort::new(host);
    match st
        .reconciler
        .apply_page_result(&mut storage, page_result, &st.now_iso)
    {
        Ok(OrgReadModelStep::FetchPage { path_and_query }) => {
            OrgReadModelPageOutcome::FetchNext(path_and_query)
        }
        Ok(OrgReadModelStep::Complete(outcome)) => OrgReadModelPageOutcome::Finished {
            result: encode_remote_workflow_result(
                "remoteOrgWorkflow",
                "syncReadModel",
                Some(st.workflow_id),
                true,
                encode_org_read_model_outcome(&outcome),
            ),
            invalidate: &["org-manager", "explorer", "system-monitor"],
        },
        Err(err) => OrgReadModelPageOutcome::Finished {
            result: encode_remote_workflow_result(
                "remoteOrgWorkflow",
                "syncReadModel",
                Some(st.workflow_id),
                false,
                encode_sync_error_payload(&err, false),
            ),
            invalidate: &[],
        },
    }
}

/// Executes a tape-driven org workflow against concrete engine ports.
pub(crate) fn execute_org_workflow<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &OrgWorkflowSpec,
    now_ms: u64,
    now_iso: &str,
    last_ok_body: Option<&[u8]>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        OrgWorkflowSpec::SyncDataUsage {
            organization_id,
            requester_user_id,
        } => {
            let outcome = sync_organization_data_usage(
                storage,
                client,
                organization_id,
                requester_user_id,
                now_iso,
            )?;
            let data = match outcome {
                OrgDataUsageSyncOutcome::Synced(usage) => json!({
                    "outcome": "synced",
                    "usage": encode_org_data_usage(&usage),
                }),
                OrgDataUsageSyncOutcome::AccessDenied => json!({ "outcome": "access_denied" }),
            };
            Ok((data, vec!["org-manager", "system-monitor"]))
        }
        OrgWorkflowSpec::ListPendingBlobDeletions {
            organization_id,
            query,
        } => {
            let _page = list_organization_pending_blob_deletions(client, organization_id, query)?;
            Ok((parse_validated_json_body(last_ok_body)?, Vec::new()))
        }
        OrgWorkflowSpec::Billing {
            organization_id,
            action,
        } => execute_org_billing(client, organization_id, action, now_ms, last_ok_body),
        OrgWorkflowSpec::PolicyJournalRecover {
            scope,
            signing_public_key,
            read_model_cursor,
        } => {
            let outcome = recover_journaled_principal_mutation(
                storage,
                client,
                scope,
                signing_public_key,
                read_model_cursor.as_deref(),
            )?;
            let (data, slices) = match outcome {
                JournalRecoveryOutcome::NothingPending => {
                    (json!({ "outcome": "nothing_pending" }), Vec::new())
                }
                JournalRecoveryOutcome::Recovered { mutation, response } => (
                    json!({
                        "outcome": "recovered",
                        "mutation": mutation.to_json(),
                        "response": response,
                    }),
                    vec!["org-manager", "system-monitor"],
                ),
                JournalRecoveryOutcome::OutcomeUnknown { error } => (
                    json!({
                        "outcome": "outcome_unknown",
                        "error": error.to_string(),
                    }),
                    Vec::new(),
                ),
            };
            Ok((data, slices))
        }
    }
}

fn execute_org_billing(
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    org_id: &str,
    action: &OrgBillingOp,
    now_ms: u64,
    last_ok_body: Option<&[u8]>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let now_i64 = i64::try_from(now_ms).unwrap_or(i64::MAX);
    let data = match action {
        OrgBillingOp::GetStatus => {
            let b = get_organization_billing(client, org_id)?;
            encode_billing_with_view(&b, now_i64, last_ok_body)?
        }
        OrgBillingOp::GetHistory => {
            let _ = get_organization_billing_history(client, org_id)?;
            parse_validated_json_body(last_ok_body)?
        }
        OrgBillingOp::GetManagementUrl => {
            let url = get_organization_billing_management_url(client, org_id)?;
            json!({ "managementUrl": url })
        }
        OrgBillingOp::CheckNativeEligibility { store } => {
            let res = check_native_purchase_eligibility(client, org_id, *store)?;
            match res {
                OrganizationNativePurchaseEligibility::Eligible => json!({ "eligible": true }),
                OrganizationNativePurchaseEligibility::Ineligible(reason) => json!({
                    "eligible": false,
                    "reason": ineligibility_reason_str(reason),
                }),
            }
        }
        OrgBillingOp::StartTrial => {
            let b = start_organization_trial(client, org_id)?;
            encode_billing_with_view(&b, now_i64, last_ok_body)?
        }
        OrgBillingOp::ClaimNativeSubscription { store } => {
            let b = claim_native_organization_subscription(client, org_id, *store)?;
            encode_billing_with_view(&b, now_i64, last_ok_body)?
        }
        OrgBillingOp::GetStripeOptions => {
            let _ = get_stripe_checkout_options(client, org_id)?;
            parse_validated_json_body(last_ok_body)?
        }
        OrgBillingOp::CreateStripeCheckout { price_id } => {
            let intent = create_stripe_checkout(client, org_id, price_id)?;
            json!({
                "subscriptionId": intent.subscription_id,
                "clientSecret": intent.client_secret,
            })
        }
        OrgBillingOp::CreateStripeCheckoutSession {
            price_id,
            return_url,
        } => {
            let url = create_stripe_checkout_session(client, org_id, price_id, return_url)?;
            json!({ "url": url })
        }
        OrgBillingOp::CancelStripeSubscription => {
            let cancel_at = cancel_stripe_subscription(client, org_id)?;
            json!({ "cancelAt": cancel_at })
        }
        OrgBillingOp::ChangeStripePlan {
            price_id,
            current_seat_count,
        } => {
            let change = change_stripe_plan(client, org_id, price_id, *current_seat_count)?;
            json!({
                "change": change.map(|c| match c {
                    StripePlanChange::Upgraded => "upgraded",
                    StripePlanChange::Scheduled => "scheduled",
                    StripePlanChange::Kept => "kept",
                }),
            })
        }
    };
    let slices = match action {
        OrgBillingOp::StartTrial
        | OrgBillingOp::ClaimNativeSubscription { .. }
        | OrgBillingOp::CancelStripeSubscription
        | OrgBillingOp::ChangeStripePlan { .. } => vec!["org-manager", "system-monitor"],
        _ => Vec::new(),
    };
    Ok((data, slices))
}

fn encode_billing_with_view(
    billing: &OrganizationBilling,
    now_ms: i64,
    last_ok_body: Option<&[u8]>,
) -> Result<Value, SyncError> {
    let view = resolve_organization_billing_view(billing, now_ms);
    Ok(json!({
        "billing": parse_validated_json_body(last_ok_body)?,
        "view": encode_billing_view(&view),
    }))
}

fn encode_billing_view(view: &OrganizationBillingView) -> Value {
    json!({
        "status": billing_status_str(view.status),
        "isLocal": view.is_local(),
        "isTrialing": view.is_trialing(),
        "isActive": view.is_active(),
        "canSync": view.can_sync,
        "syncSeatUnavailable": view.sync_seat_unavailable(),
        "needsAttention": view.needs_attention(),
        "trialDaysRemaining": view.trial_days_remaining(),
        "trialEndsAtMs": view.trial_ends_at_ms,
        "currentPeriodStartsAtMs": view.current_period_starts_at_ms,
        "currentPeriodEndsAtMs": view.current_period_ends_at_ms,
        "seatCount": view.seat_count,
        "assignedSeatCount": view.assigned_seat_count,
        "currentUserHasSyncSeat": view.current_user_has_sync_seat,
        "pendingSeatCount": view.pending_seat_count,
        "canCancelDirectly": view.can_cancel_directly,
        "subscriptionSource": view.subscription_source.map(|s| match s {
            OrganizationBillingSubscriptionSource::Native => "native",
            OrganizationBillingSubscriptionSource::Stripe => "stripe",
        }),
    })
}

const fn billing_status_str(status: OrganizationBillingStatus) -> &'static str {
    match status {
        OrganizationBillingStatus::Local => "local",
        OrganizationBillingStatus::Trialing => "trialing",
        OrganizationBillingStatus::Active => "active",
        OrganizationBillingStatus::Disabled => "disabled",
        OrganizationBillingStatus::Deleting => "deleting",
        OrganizationBillingStatus::Purged => "purged",
    }
}

const fn ineligibility_reason_str(
    reason: OrganizationNativePurchaseIneligibilityReason,
) -> &'static str {
    match reason {
        OrganizationNativePurchaseIneligibilityReason::OrganizationAdminRequired => {
            "organization_admin_required"
        }
        OrganizationNativePurchaseIneligibilityReason::PersonalOrganizationRequired => {
            "personal_organization_required"
        }
        OrganizationNativePurchaseIneligibilityReason::TerminalOrganization => {
            "terminal_organization"
        }
        OrganizationNativePurchaseIneligibilityReason::StripeSubscriptionConflict => {
            "stripe_subscription_conflict"
        }
        OrganizationNativePurchaseIneligibilityReason::ExistingSubscriptionConflict => {
            "existing_subscription_conflict"
        }
        OrganizationNativePurchaseIneligibilityReason::NativeSubscriptionBuyerMismatch => {
            "native_subscription_buyer_mismatch"
        }
    }
}

/// Encodes `OrgReadModelReconcileOutcome` for `syncReadModel` workflow completion.
pub(crate) fn encode_org_read_model_outcome(outcome: &OrgReadModelReconcileOutcome) -> Value {
    match outcome {
        OrgReadModelReconcileOutcome::Reconciled {
            pages_applied,
            snapshot,
        } => json!({
            "outcome": "reconciled",
            "pagesApplied": pages_applied,
            "snapshot": encode_org_read_model_snapshot(snapshot),
        }),
        OrgReadModelReconcileOutcome::AccessDenied => json!({ "outcome": "access_denied" }),
    }
}

fn encode_org_read_model_snapshot(snap: &OrgReadModelSnapshot) -> Value {
    json!({
        "organizationId": snap.state.organization_id,
        "cursor": snap.state.cursor,
        "profileDocumentId": snap.state.profile_document_id,
        "memberGroupId": snap.state.member_group_id,
        "memberGroupStateHash": snap.state.member_group_state_hash,
        "organizationStateHash": snap.state.organization_state_hash,
        "organizationStateVersion": snap.state.organization_state_version,
        "organizationKeyEpoch": snap.state.organization_key_epoch,
        "organizationKeyFingerprint": snap.state.organization_key_fingerprint,
        "organizationMemberCount": snap.state.organization_member_count,
        "directoryUserCount": snap.directory_users.len(),
        "groupCount": snap.groups.len(),
        "groupMemberCount": snap.group_members.len(),
        "grantCount": snap.grants.len(),
        "updatedAt": snap.state.updated_at,
    })
}

fn encode_org_data_usage(usage: &OrganizationDataUsage) -> Value {
    let breakdown: Vec<Value> = usage
        .documents
        .breakdown
        .iter()
        .map(|b| {
            json!({
                "category": b.category.as_str(),
                "byteLength": b.byte_length,
                "documentCount": b.document_count,
                "updateCount": b.update_count,
            })
        })
        .collect();
    json!({
        "organizationId": usage.organization_id,
        "blobs": {
            "blobCount": usage.blobs.blob_count,
            "byteLength": usage.blobs.byte_length,
        },
        "documents": {
            "breakdown": breakdown,
            "byteLength": usage.documents.byte_length,
            "documentCount": usage.documents.document_count,
            "updateCount": usage.documents.update_count,
        },
        "totalByteLength": usage.total_byte_length,
    })
}

/// Parses the validated raw HTTP response JSON body recorded by `TapeHttpPort`.
#[inline(never)]
pub(crate) fn parse_validated_json_body(last_ok_body: Option<&[u8]>) -> Result<Value, SyncError> {
    let bytes = last_ok_body
        .ok_or_else(|| SyncError::Protocol("missing validated HTTP response body".to_owned()))?;
    serde_json::from_slice(bytes)
        .map_err(|e| SyncError::Protocol(format!("failed to parse validated JSON body: {e}")))
}
