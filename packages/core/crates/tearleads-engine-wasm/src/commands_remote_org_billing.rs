//! Step-driven commercial billing and root `RevenueCat` workflow specs,
//! executors, and view encoders (compiled only when the `billing` feature is
//! enabled).

use serde_json::{Value, json};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_billing::{
    NativeSubscriptionStore, OrganizationBilling, OrganizationBillingStatus,
    OrganizationBillingSubscriptionSource, OrganizationBillingView,
    OrganizationNativePurchaseEligibility, OrganizationNativePurchaseIneligibilityReason,
    StripePlanChange, cancel_stripe_subscription, change_stripe_plan,
    check_native_purchase_eligibility, claim_native_organization_subscription,
    create_stripe_checkout, create_stripe_checkout_session, get_organization_billing,
    get_organization_billing_history, get_organization_billing_management_url,
    get_stripe_checkout_options, resolve_organization_billing_view, start_organization_trial,
};
use tearleads_engine::admin::root::{
    RootAdminContext, RootRevenuecatDisposition, root_list_organization_revenuecat_events,
    root_list_revenuecat_events_report,
};
use tearleads_engine::sync::SyncError;

use crate::commands_remote_org::parse_validated_json_body;
use crate::host_bridge::FixedClock;
use crate::sync_effects::StepHttpPort;

/// Typed billing action for `EngineBillingService/RemoteBillingWorkflow`.
#[derive(Debug)]
pub(crate) enum OrgBillingOp {
    GetStatus,
    GetHistory,
    GetManagementUrl,
    CheckNativeEligibility {
        store: NativeSubscriptionStore,
    },
    StartTrial,
    ClaimNativeSubscription {
        store: NativeSubscriptionStore,
    },
    GetStripeOptions,
    CreateStripeCheckout {
        price_id: String,
    },
    CreateStripeCheckoutSession {
        price_id: String,
        return_url: String,
    },
    CancelStripeSubscription,
    ChangeStripePlan {
        price_id: String,
        current_seat_count: u64,
    },
}

/// Typed specification for `EngineBillingService/RemoteBillingWorkflow`.
#[derive(Debug)]
pub(crate) struct OrgBillingSpec {
    pub(crate) organization_id: String,
    pub(crate) action: OrgBillingOp,
}

/// Typed `/root/*` `RevenueCat` operation for `EngineBillingService/RemoteRootBillingAdmin`.
#[derive(Debug)]
pub(crate) enum RootBillingAdminOp {
    ListOrganizationRevenuecatEvents {
        organization_id: String,
        cursor: Option<String>,
        limit: Option<u32>,
    },
    ListRevenuecatEventsReport {
        cursor: Option<String>,
        limit: Option<u32>,
        disposition: Option<RootRevenuecatDisposition>,
    },
}

/// Typed specification for `EngineBillingService/RemoteRootBillingAdmin`.
#[derive(Debug)]
pub(crate) struct RootBillingAdminSpec {
    pub(crate) is_root: bool,
    pub(crate) op: RootBillingAdminOp,
}

impl RootBillingAdminSpec {
    pub(crate) const fn operation_name(&self) -> &'static str {
        match &self.op {
            RootBillingAdminOp::ListOrganizationRevenuecatEvents { .. } => {
                "listOrganizationRevenuecatEvents"
            }
            RootBillingAdminOp::ListRevenuecatEventsReport { .. } => "listRevenuecatEventsReport",
        }
    }
}

pub(crate) fn execute_root_billing_admin(
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &RootBillingAdminSpec,
    last_ok_body: Option<&[u8]>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let ctx = RootAdminContext::new(spec.is_root);
    match &spec.op {
        RootBillingAdminOp::ListOrganizationRevenuecatEvents {
            organization_id,
            cursor,
            limit,
        } => {
            let _ = root_list_organization_revenuecat_events(
                ctx,
                client,
                organization_id,
                cursor.as_deref(),
                *limit,
            )?;
        }
        RootBillingAdminOp::ListRevenuecatEventsReport {
            cursor,
            limit,
            disposition,
        } => {
            let _ = root_list_revenuecat_events_report(
                ctx,
                client,
                cursor.as_deref(),
                *limit,
                *disposition,
            )?;
        }
    }
    Ok((parse_validated_json_body(last_ok_body)?, Vec::new()))
}

pub(crate) fn execute_org_billing(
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
    use OrganizationNativePurchaseIneligibilityReason as R;
    match reason {
        R::OrganizationAdminRequired => "organization_admin_required",
        R::PersonalOrganizationRequired => "personal_organization_required",
        R::TerminalOrganization => "terminal_organization",
        R::StripeSubscriptionConflict => "stripe_subscription_conflict",
        R::ExistingSubscriptionConflict => "existing_subscription_conflict",
        R::NativeSubscriptionBuyerMismatch => "native_subscription_buyer_mismatch",
    }
}
