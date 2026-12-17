//! Stateful Protobuf handlers for optional commercial `EngineBillingService`
//! (`tearleads.engine.billing.v1`), compiled only when the `billing` Cargo
//! feature is enabled.

use tearleads_engine::admin::org_billing::{
    NativeSubscriptionStore, OrganizationBilling, OrganizationBillingPhase,
    OrganizationBillingStatus as EngineStatus,
    OrganizationBillingSubscriptionSource as EngineSource, resolve_organization_billing_view,
};
use tearleads_engine::admin::root::RootRevenuecatDisposition;
use tearleads_proto::engine::billing::v1::{
    BillingWorkflowAction, EngineBillingServiceHandler, NativeSubscriptionStoreKind,
    OrganizationBillingPhaseKind, OrganizationBillingStatus as ProtoStatus,
    OrganizationBillingSubscriptionSource as ProtoSource, RemoteBillingWorkflowRequest,
    RemoteBillingWorkflowResponse, RemoteRootBillingAdminRequest, RemoteRootBillingAdminResponse,
    ResolveBillingViewRequest, ResolveBillingViewResponse, RootBillingAdminOperation,
    RootRevenuecatDispositionFilter,
};

use crate::commands_remote_org_billing::{
    OrgBillingOp, OrgBillingSpec, RootBillingAdminOp, RootBillingAdminSpec,
};
use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, require_opt_non_empty,
    validate_opt_non_empty,
};
use crate::proto_remote::start_and_finish_remote_tape;
use crate::remote_tape::RemoteTapeSpec;

fn map_proto_status(raw: i32) -> Result<EngineStatus, EngineProtoError> {
    match ProtoStatus::try_from(raw).ok() {
        Some(ProtoStatus::Local) => Ok(EngineStatus::Local),
        Some(ProtoStatus::Trialing) => Ok(EngineStatus::Trialing),
        Some(ProtoStatus::Active) => Ok(EngineStatus::Active),
        Some(ProtoStatus::Disabled) => Ok(EngineStatus::Disabled),
        Some(ProtoStatus::Deleting) => Ok(EngineStatus::Deleting),
        Some(ProtoStatus::Purged) => Ok(EngineStatus::Purged),
        _ => Err(EngineProtoError::invalid_argument(format!(
            "unsupported organization billing status '{raw}'"
        ))),
    }
}

fn map_engine_status(status: EngineStatus) -> ProtoStatus {
    match status {
        EngineStatus::Local => ProtoStatus::Local,
        EngineStatus::Trialing => ProtoStatus::Trialing,
        EngineStatus::Active => ProtoStatus::Active,
        EngineStatus::Disabled => ProtoStatus::Disabled,
        EngineStatus::Deleting => ProtoStatus::Deleting,
        EngineStatus::Purged => ProtoStatus::Purged,
    }
}

fn map_proto_source(raw: i32) -> Result<Option<EngineSource>, EngineProtoError> {
    match ProtoSource::try_from(raw).ok() {
        Some(ProtoSource::Unspecified) => Ok(None),
        Some(ProtoSource::Native) => Ok(Some(EngineSource::Native)),
        Some(ProtoSource::Stripe) => Ok(Some(EngineSource::Stripe)),
        None => Err(EngineProtoError::invalid_argument(format!(
            "unsupported subscription source '{raw}'"
        ))),
    }
}

fn map_engine_source(source: Option<EngineSource>) -> ProtoSource {
    match source {
        None => ProtoSource::Unspecified,
        Some(EngineSource::Native) => ProtoSource::Native,
        Some(EngineSource::Stripe) => ProtoSource::Stripe,
    }
}

fn map_native_store(raw: i32) -> Result<NativeSubscriptionStore, EngineProtoError> {
    match NativeSubscriptionStoreKind::try_from(raw) {
        Ok(NativeSubscriptionStoreKind::AppStore) => Ok(NativeSubscriptionStore::AppStore),
        Ok(NativeSubscriptionStoreKind::PlayStore) => Ok(NativeSubscriptionStore::PlayStore),
        Ok(NativeSubscriptionStoreKind::TestStore) => Ok(NativeSubscriptionStore::TestStore),
        Ok(NativeSubscriptionStoreKind::Unspecified) | Err(_) => {
            Err(EngineProtoError::invalid_argument(format!(
                "unsupported native subscription store '{raw}'"
            )))
        }
    }
}

fn map_revenuecat_disposition(
    raw: i32,
) -> Result<Option<RootRevenuecatDisposition>, EngineProtoError> {
    match RootRevenuecatDispositionFilter::try_from(raw) {
        Ok(RootRevenuecatDispositionFilter::Unspecified) => Ok(None),
        Ok(RootRevenuecatDispositionFilter::Unmatched) => {
            Ok(Some(RootRevenuecatDisposition::Unmatched))
        }
        Ok(RootRevenuecatDispositionFilter::Ignored) => {
            Ok(Some(RootRevenuecatDisposition::Ignored))
        }
        Ok(RootRevenuecatDispositionFilter::Both) => Ok(Some(RootRevenuecatDisposition::Both)),
        Err(_) => Err(EngineProtoError::invalid_argument(format!(
            "unsupported revenuecat disposition '{raw}'"
        ))),
    }
}

fn decode_billing_action(
    request: &RemoteBillingWorkflowRequest,
) -> Result<OrgBillingOp, EngineProtoError> {
    let action = BillingWorkflowAction::try_from(request.action).map_err(|_| {
        EngineProtoError::invalid_argument(format!(
            "unknown org billing action '{}'",
            request.action
        ))
    })?;
    match action {
        BillingWorkflowAction::Unspecified => Err(EngineProtoError::invalid_argument(
            "missing required 'action' on RemoteBillingWorkflowRequest",
        )),
        BillingWorkflowAction::GetStatus => Ok(OrgBillingOp::GetStatus),
        BillingWorkflowAction::GetHistory => Ok(OrgBillingOp::GetHistory),
        BillingWorkflowAction::GetManagementUrl => Ok(OrgBillingOp::GetManagementUrl),
        BillingWorkflowAction::CheckNativeEligibility => Ok(OrgBillingOp::CheckNativeEligibility {
            store: map_native_store(request.store)?,
        }),
        BillingWorkflowAction::StartTrial => Ok(OrgBillingOp::StartTrial),
        BillingWorkflowAction::ClaimNativeSubscription => {
            Ok(OrgBillingOp::ClaimNativeSubscription {
                store: map_native_store(request.store)?,
            })
        }
        BillingWorkflowAction::GetStripeOptions => Ok(OrgBillingOp::GetStripeOptions),
        BillingWorkflowAction::CreateStripeCheckout => Ok(OrgBillingOp::CreateStripeCheckout {
            price_id: require_opt_non_empty(request.price_id.as_deref(), "priceId")?.to_owned(),
        }),
        BillingWorkflowAction::CreateStripeCheckoutSession => {
            Ok(OrgBillingOp::CreateStripeCheckoutSession {
                price_id: require_opt_non_empty(request.price_id.as_deref(), "priceId")?.to_owned(),
                return_url: require_opt_non_empty(request.return_url.as_deref(), "returnUrl")?
                    .to_owned(),
            })
        }
        BillingWorkflowAction::CancelStripeSubscription => {
            Ok(OrgBillingOp::CancelStripeSubscription)
        }
        BillingWorkflowAction::ChangeStripePlan => {
            let price_id =
                require_opt_non_empty(request.price_id.as_deref(), "priceId")?.to_owned();
            let current_seat_count =
                request
                    .current_seat_count
                    .filter(|&n| n >= 1)
                    .ok_or_else(|| {
                        EngineProtoError::invalid_argument(
                            "'currentSeatCount' must be an integer >= 1",
                        )
                    })?;
            Ok(OrgBillingOp::ChangeStripePlan {
                price_id,
                current_seat_count,
            })
        }
    }
}

impl<H: EngineHostCallbacks> EngineBillingServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn resolve_billing_view(
        &mut self,
        request: ResolveBillingViewRequest,
    ) -> Result<ResolveBillingViewResponse, Self::Error> {
        let snapshot = request.billing.ok_or_else(|| {
            EngineProtoError::invalid_argument("missing required field 'billing'")
        })?;
        let organization_id =
            require_non_empty(&snapshot.organization_id, "billing.organizationId")?;
        let status = map_proto_status(snapshot.status)?;
        let subscription_source = map_proto_source(snapshot.subscription_source)?;
        let now_ms = request
            .now_ms
            .unwrap_or_else(|| i64::try_from(self.host.now_ms()).unwrap_or(i64::MAX));

        let billing = OrganizationBilling {
            organization_id: organization_id.to_owned(),
            active_member_count: snapshot.active_member_count,
            assigned_seat_count: snapshot.assigned_seat_count,
            assigned_user_ids: snapshot.assigned_user_ids,
            current_user_has_sync_seat: snapshot.current_user_has_sync_seat,
            status,
            trial_ends_at: snapshot.trial_ends_at,
            provider: snapshot.provider,
            can_cancel_directly: snapshot.can_cancel_directly,
            subscription_source,
            current_period_starts_at: snapshot.current_period_starts_at,
            current_period_ends_at: snapshot.current_period_ends_at,
            seat_count: snapshot.seat_count,
            pending_seat_count: snapshot.pending_seat_count,
            disabled_at: snapshot.disabled_at,
            purge_after: snapshot.purge_after,
        };
        let view = resolve_organization_billing_view(&billing, now_ms);
        let phase = match view.phase {
            OrganizationBillingPhase::Local => OrganizationBillingPhaseKind::Local,
            OrganizationBillingPhase::Active => OrganizationBillingPhaseKind::Active,
            OrganizationBillingPhase::Trialing { .. } => OrganizationBillingPhaseKind::Trialing,
            OrganizationBillingPhase::Inactive { .. } => OrganizationBillingPhaseKind::Inactive,
        };

        Ok(ResolveBillingViewResponse {
            status: map_engine_status(view.status).into(),
            phase: phase.into(),
            is_local: view.is_local(),
            is_trialing: view.is_trialing(),
            is_active: view.is_active(),
            can_sync: view.can_sync,
            sync_seat_unavailable: view.sync_seat_unavailable(),
            needs_attention: view.needs_attention(),
            trial_days_remaining: view.trial_days_remaining(),
            trial_ends_at_ms: view.trial_ends_at_ms,
            current_period_starts_at_ms: view.current_period_starts_at_ms,
            current_period_ends_at_ms: view.current_period_ends_at_ms,
            seat_count: view.seat_count,
            assigned_seat_count: view.assigned_seat_count,
            current_user_has_sync_seat: view.current_user_has_sync_seat,
            pending_seat_count: view.pending_seat_count,
            can_cancel_directly: view.can_cancel_directly,
            subscription_source: map_engine_source(view.subscription_source).into(),
        })
    }

    fn remote_billing_workflow(
        &mut self,
        request: RemoteBillingWorkflowRequest,
    ) -> Result<RemoteBillingWorkflowResponse, Self::Error> {
        let organization_id =
            require_non_empty(&request.organization_id, "organizationId")?.to_owned();
        let action = decode_billing_action(&request)?;
        let spec = RemoteTapeSpec::BillingWorkflow(Box::new(OrgBillingSpec {
            organization_id,
            action,
        }));
        let status = start_and_finish_remote_tape(
            self,
            spec,
            true,
            request.now_iso.as_deref(),
            request.claim_token.as_deref(),
        )?;
        Ok(RemoteBillingWorkflowResponse { status })
    }

    fn remote_root_billing_admin(
        &mut self,
        request: RemoteRootBillingAdminRequest,
    ) -> Result<RemoteRootBillingAdminResponse, Self::Error> {
        let operation = RootBillingAdminOperation::try_from(request.operation).map_err(|_| {
            EngineProtoError::invalid_argument(format!(
                "unknown RemoteRootBillingAdminRequest operation '{}'",
                request.operation
            ))
        })?;
        let cursor =
            validate_opt_non_empty(request.cursor.as_deref(), "cursor")?.map(str::to_owned);
        let op = match operation {
            RootBillingAdminOperation::Unspecified => {
                return Err(EngineProtoError::invalid_argument(
                    "missing required 'operation' on RemoteRootBillingAdminRequest",
                ));
            }
            RootBillingAdminOperation::ListOrganizationRevenuecatEvents => {
                RootBillingAdminOp::ListOrganizationRevenuecatEvents {
                    organization_id: require_opt_non_empty(
                        request.organization_id.as_deref(),
                        "organizationId",
                    )?
                    .to_owned(),
                    cursor,
                    limit: request.limit,
                }
            }
            RootBillingAdminOperation::ListRevenuecatEventsReport => {
                RootBillingAdminOp::ListRevenuecatEventsReport {
                    cursor,
                    limit: request.limit,
                    disposition: map_revenuecat_disposition(request.disposition)?,
                }
            }
        };
        let spec = RemoteTapeSpec::RootBillingAdmin(Box::new(RootBillingAdminSpec {
            is_root: request.is_root,
            op,
        }));
        let status = start_and_finish_remote_tape(
            self,
            spec,
            true,
            request.now_iso.as_deref(),
            request.claim_token.as_deref(),
        )?;
        Ok(RemoteRootBillingAdminResponse { status })
    }
}
