//! Organization billing workflows covering all 11 `/organizations/{id}/billing*`
//! endpoints (status, history, management URL, trial, native eligibility/claim,
//! Stripe options/inline checkout/hosted session/cancel/plan change) plus
//! [`resolve_organization_billing_view`].

use serde_json::json;
use tearleads_client::ports::{ClockPort, HttpPort};

use super::http::AdminHttpClient;
#[cfg(test)]
pub(crate) use super::org_billing_parse::parse_iso_ms as parse_iso_ms_for_test;
use super::org_billing_parse::{
    parse_iso_ms, parse_native_eligibility, parse_organization_billing,
    parse_organization_billing_history, parse_stripe_options,
};
pub use super::org_billing_types::{
    NativeSubscriptionStore, OrganizationBilling, OrganizationBillingHistory,
    OrganizationBillingHistoryEntry, OrganizationBillingPhase, OrganizationBillingStatus,
    OrganizationBillingSubscriptionSource, OrganizationBillingView,
    OrganizationNativePurchaseEligibility, OrganizationNativePurchaseIneligibilityReason,
    StripeCheckoutIntent, StripePlanChange, StripeSyncOption, SyncBillingTierId,
};
use super::wire::{opt_i64, opt_str, push_query_param, req_non_empty_str, req_obj, req_str};
use crate::sync::{SyncError, validate_path_segment};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// Fetches organization billing status via `GET /organizations/{organization_id}/billing`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn get_organization_billing<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
) -> Result<OrganizationBilling, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let resp = client.get_json(&format!("/organizations/{organization_id}/billing"), true)?;
    parse_organization_billing(&resp)
}

/// Lists durable billing lifecycle/seat/invoice events via
/// `GET /organizations/{organization_id}/billing/history`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn get_organization_billing_history<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
) -> Result<OrganizationBillingHistory, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let resp = client.get_json(
        &format!("/organizations/{organization_id}/billing/history"),
        true,
    )?;
    parse_organization_billing_history(&resp)
}

/// Fetches the native store management URL (`Option<String>`) via
/// `GET /organizations/{organization_id}/billing/management-url`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn get_organization_billing_management_url<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
) -> Result<Option<String>, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let resp = client.get_json(
        &format!("/organizations/{organization_id}/billing/management-url"),
        true,
    )?;
    let root = req_obj(&resp, "billing_management_url")?;
    opt_str(root, "managementUrl", "billing_management_url")
}

/// Checks native store purchase eligibility via
/// `GET /organizations/{organization_id}/billing/native/eligibility?store={store}`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn check_native_purchase_eligibility<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    store: NativeSubscriptionStore,
) -> Result<OrganizationNativePurchaseEligibility, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let mut path = format!("/organizations/{organization_id}/billing/native/eligibility");
    push_query_param(&mut path, "store", store.as_str());
    let resp = client.get_json(&path, true)?;
    parse_native_eligibility(&resp)
}

/// Starts (or idempotently reads) an organization's free trial via
/// `POST /organizations/{organization_id}/billing/trial`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn start_organization_trial<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
) -> Result<OrganizationBilling, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let resp = client.post_json(
        &format!("/organizations/{organization_id}/billing/trial"),
        None,
        true,
    )?;
    parse_organization_billing(&resp)
}

/// Claims a verified native store subscription for an organization via
/// `POST /organizations/{organization_id}/billing/native/{store}/claim`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn claim_native_organization_subscription<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    store: NativeSubscriptionStore,
) -> Result<OrganizationBilling, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let path = format!(
        "/organizations/{organization_id}/billing/native/{}/claim",
        store.as_str()
    );
    let resp = client.post_json(&path, None, true)?;
    parse_organization_billing(&resp)
}

/// Lists Stripe checkout options covering the organization's roster via
/// `GET /organizations/{organization_id}/billing/stripe/options`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn get_stripe_checkout_options<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
) -> Result<Vec<StripeSyncOption>, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let resp = client.get_json(
        &format!("/organizations/{organization_id}/billing/stripe/options"),
        true,
    )?;
    parse_stripe_options(&resp)
}

/// Starts or resumes an inline Stripe subscription checkout via
/// `POST /organizations/{organization_id}/billing/stripe/checkout`.
///
/// # Errors
/// Returns [`SyncError`] on invalid IDs, HTTP error (including `409`), or malformed response.
pub fn create_stripe_checkout<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    price_id: &str,
) -> Result<StripeCheckoutIntent, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    if price_id.is_empty() {
        return Err(SyncError::Protocol("priceId must be non-empty".to_owned()));
    }
    let body = json!({ "priceId": price_id });
    let resp = client.post_json(
        &format!("/organizations/{organization_id}/billing/stripe/checkout"),
        Some(&body),
        true,
    )?;
    let root = req_obj(&resp, "stripe_checkout_intent")?;
    Ok(StripeCheckoutIntent {
        subscription_id: req_non_empty_str(root, "subscriptionId", "stripe_checkout_intent")?,
        client_secret: req_non_empty_str(root, "clientSecret", "stripe_checkout_intent")?,
    })
}

/// Creates a hosted Stripe checkout session fallback via
/// `POST /organizations/{organization_id}/billing/stripe/checkout-session`,
/// returning `Ok(None)` when Stripe checkout is unconfigured.
///
/// # Errors
/// Returns [`SyncError`] on invalid params, HTTP error, or malformed response.
pub fn create_stripe_checkout_session<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    price_id: &str,
    return_url: &str,
) -> Result<Option<String>, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    if price_id.is_empty() || return_url.is_empty() {
        return Err(SyncError::Protocol(
            "priceId and returnUrl must be non-empty".to_owned(),
        ));
    }
    let body = json!({ "priceId": price_id, "returnUrl": return_url });
    let resp = client.post_json(
        &format!("/organizations/{organization_id}/billing/stripe/checkout-session"),
        Some(&body),
        true,
    )?;
    let root = req_obj(&resp, "stripe_checkout_session")?;
    opt_str(root, "url", "stripe_checkout_session")
}

/// Cancels an active Stripe subscription at period end via
/// `POST /organizations/{organization_id}/billing/stripe/cancel`,
/// returning the Unix seconds `cancelAt` or `None` when already cancelling.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn cancel_stripe_subscription<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
) -> Result<Option<i64>, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let resp = client.post_json(
        &format!("/organizations/{organization_id}/billing/stripe/cancel"),
        None,
        true,
    )?;
    let root = req_obj(&resp, "stripe_cancel")?;
    opt_i64(root, "cancelAt", "stripe_cancel")
}

/// Changes an active Stripe subscription's plan via
/// `POST /organizations/{organization_id}/billing/stripe/plan`.
///
/// Returns `Ok(None)` on HTTP 503 because the server answers bare 503 (without
/// an error `code`) when Stripe is unconfigured, matching
/// `packages/client-sdk/src/workflows/organizations/billing.ts`.
///
/// # Errors
/// Returns [`SyncError`] on invalid params, non-503 HTTP error, or malformed response.
pub fn change_stripe_plan<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    price_id: &str,
    current_seat_count: u64,
) -> Result<Option<StripePlanChange>, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    if price_id.is_empty() || current_seat_count == 0 {
        return Err(SyncError::Protocol(
            "priceId must be non-empty and currentSeatCount >= 1".to_owned(),
        ));
    }
    let body = json!({ "priceId": price_id, "currentSeatCount": current_seat_count });
    let resp = match client.post_json(
        &format!("/organizations/{organization_id}/billing/stripe/plan"),
        Some(&body),
        true,
    ) {
        Ok(v) => v,
        Err(SyncError::HttpStatus { status: 503, .. }) => return Ok(None),
        Err(err) => return Err(err),
    };
    let root = req_obj(&resp, "stripe_plan_change")?;
    let raw = req_str(root, "change", "stripe_plan_change")?;
    let change = StripePlanChange::parse(&raw).ok_or_else(|| {
        SyncError::Protocol(format!("invalid stripe plan change outcome '{raw}'"))
    })?;
    Ok(Some(change))
}

/// Projects an [`OrganizationBilling`] snapshot into a presentation/gating view
/// mirroring `resolveOrganizationBillingView` in the TypeScript SDK.
#[must_use]
pub fn resolve_organization_billing_view(
    billing: &OrganizationBilling,
    now_ms: i64,
) -> OrganizationBillingView {
    let trial_ends_at_ms = billing.trial_ends_at.as_deref().and_then(parse_iso_ms);
    let current_period_starts_at_ms = billing
        .current_period_starts_at
        .as_deref()
        .and_then(parse_iso_ms);
    let current_period_ends_at_ms = billing
        .current_period_ends_at
        .as_deref()
        .and_then(parse_iso_ms);

    let is_active = billing.status == OrganizationBillingStatus::Active
        && current_period_ends_at_ms.is_none_or(|end| end > now_ms);
    let is_trialing = billing.status == OrganizationBillingStatus::Trialing
        && trial_ends_at_ms.is_some_and(|end| end > now_ms);
    let organization_can_sync = is_active || is_trialing;
    let can_sync = organization_can_sync && billing.current_user_has_sync_seat;

    let trial_days = if billing.status == OrganizationBillingStatus::Trialing {
        trial_ends_at_ms.map(|end| {
            let diff = end.saturating_sub(now_ms);
            if diff <= 0 {
                0
            } else {
                u64::try_from(diff.saturating_add(DAY_MS - 1) / DAY_MS).unwrap_or(0)
            }
        })
    } else {
        None
    };

    let phase = if billing.status == OrganizationBillingStatus::Local {
        OrganizationBillingPhase::Local
    } else if is_active {
        OrganizationBillingPhase::Active
    } else if is_trialing {
        OrganizationBillingPhase::Trialing {
            days_remaining: trial_days,
        }
    } else {
        OrganizationBillingPhase::Inactive {
            expired_trial_days: trial_days,
        }
    };

    OrganizationBillingView {
        status: billing.status,
        phase,
        can_sync,
        trial_ends_at_ms,
        current_period_starts_at_ms,
        current_period_ends_at_ms,
        seat_count: billing.seat_count,
        assigned_seat_count: billing.assigned_seat_count,
        current_user_has_sync_seat: billing.current_user_has_sync_seat,
        pending_seat_count: billing.pending_seat_count,
        can_cancel_directly: billing.can_cancel_directly,
        subscription_source: billing.subscription_source,
    }
}
