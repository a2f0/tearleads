//! Strict JSON parsers for root admin identities, organizations, data-usage
//! reports, `RevenueCat` webhook events, and root audit trail responses.

use serde_json::Value;

#[cfg(feature = "billing")]
use super::org_billing_parse::parse_organization_billing_history_entry;
#[cfg(feature = "billing")]
use super::org_billing_types::OrganizationBillingStatus;
use super::org_usage::parse_organization_data_usage;
use super::root_types::{
    RootAuditEvent, RootAuditEventsPage, RootDataUsageReportEntry, RootDataUsageReportPage,
    RootIdentitiesPage, RootIdentityDetail, RootIdentityOrganization, RootIdentitySession,
    RootIdentitySummary, RootOrganizationDetail, RootOrganizationIdentitiesPage,
    RootOrganizationIdentity, RootOrganizationOverview, RootOrganizationSummary,
    RootOrganizationsPage, RootRosterEntry,
};
#[cfg(feature = "billing")]
use super::root_types::{
    RootOrganizationBillingDetail, RootOrganizationBillingSummary, RootOrganizationRevenuecatEvent,
    RootOrganizationRevenuecatEventsPage, RootOrganizationStripeState, RootRevenuecatEvent,
    RootRevenuecatEventsReportPage,
};
#[cfg(feature = "billing")]
use super::wire::{opt_i64, opt_u64};
use super::wire::{
    opt_non_empty_str, opt_str, req_array, req_bool, req_non_empty_str, req_obj, req_str, req_u64,
};
use crate::sync::{SyncError, is_sha256_hex};

pub(super) fn parse_root_roster(value: &Value) -> Result<RootRosterEntry, SyncError> {
    let ctx = "root_roster";
    let obj = req_obj(value, ctx)?;
    let status = req_str(obj, "status", ctx)?;
    if status != "active" && status != "disabled" {
        return Err(SyncError::Protocol(format!(
            "invalid root roster status '{status}'"
        )));
    }
    Ok(RootRosterEntry {
        status,
        holds_seat: req_bool(obj, "holdsSeat", ctx)?,
        joined_at: req_str(obj, "joinedAt", ctx)?,
        disabled_at: opt_str(obj, "disabledAt", ctx)?,
        sync_paused_at: opt_str(obj, "syncPausedAt", ctx)?,
    })
}

pub(super) fn parse_root_identity_summary(value: &Value) -> Result<RootIdentitySummary, SyncError> {
    let ctx = "root_identity";
    let obj = req_obj(value, ctx)?;
    let fp = req_non_empty_str(obj, "signingKeyFingerprint", ctx)?;
    if !is_sha256_hex(&fp) {
        return Err(SyncError::protocol(
            "root_identity.signingKeyFingerprint must be 64-hex",
        ));
    }
    Ok(RootIdentitySummary {
        user_id: req_non_empty_str(obj, "userId", ctx)?,
        default_organization_id: req_non_empty_str(obj, "defaultOrganizationId", ctx)?,
        signing_key_fingerprint: fp,
        is_root: req_bool(obj, "isRoot", ctx)?,
        created_at: req_str(obj, "createdAt", ctx)?,
        last_active_at: opt_str(obj, "lastActiveAt", ctx)?,
        registration_source_ip_address: opt_str(obj, "registrationSourceIpAddress", ctx)?,
        suspended_at: opt_str(obj, "suspendedAt", ctx)?,
    })
}

pub(super) fn parse_root_identities_page(value: &Value) -> Result<RootIdentitiesPage, SyncError> {
    let ctx = "root_identities";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "identities", ctx)?;
    let identities = arr
        .iter()
        .map(parse_root_identity_summary)
        .collect::<Result<_, _>>()?;
    Ok(RootIdentitiesPage {
        identities,
        next_cursor: opt_str(root, "nextCursor", ctx)?,
    })
}

pub(super) fn parse_root_identity_detail(value: &Value) -> Result<RootIdentityDetail, SyncError> {
    let ctx = "root_identity_detail";
    let root = req_obj(value, ctx)?;
    let id_val = root
        .get("identity")
        .ok_or_else(|| SyncError::protocol("root_identity_detail missing identity"))?;
    let identity = parse_root_identity_summary(id_val)?;
    let sess_arr = req_array(root, "sessions", ctx)?;
    let mut sessions = Vec::with_capacity(sess_arr.len());
    for item in sess_arr {
        let obj = req_obj(item, "root_identity_session")?;
        let sid = req_non_empty_str(obj, "id", "root_identity_session")?;
        if !is_sha256_hex(&sid) {
            return Err(SyncError::protocol(
                "root_identity_session.id must be 64-hex",
            ));
        }
        let ips_arr = req_array(obj, "ipAddresses", "root_identity_session")?;
        let mut ip_addresses = Vec::with_capacity(ips_arr.len());
        for ip in ips_arr {
            let s = ip
                .as_str()
                .filter(|v| !v.is_empty())
                .ok_or_else(|| SyncError::protocol("ipAddresses must contain non-empty strings"))?;
            ip_addresses.push(s.to_owned());
        }
        sessions.push(RootIdentitySession {
            id: sid,
            created_at: req_str(obj, "createdAt", "root_identity_session")?,
            last_active_at: req_str(obj, "lastActiveAt", "root_identity_session")?,
            ip_addresses,
            last_active_ip: opt_non_empty_str(obj, "lastActiveIp", "root_identity_session")?,
            signing_key_fingerprint: req_str(
                obj,
                "signingKeyFingerprint",
                "root_identity_session",
            )?,
        });
    }
    Ok(RootIdentityDetail { identity, sessions })
}

pub(super) fn parse_root_identity_organizations(
    value: &Value,
) -> Result<Vec<RootIdentityOrganization>, SyncError> {
    let ctx = "root_identity_orgs";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "organizations", ctx)?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = req_obj(item, "root_identity_org")?;
        #[cfg(feature = "billing")]
        let billing = match obj.get("billing") {
            None | Some(Value::Null) => None,
            Some(v) => Some(parse_root_billing_summary(v)?),
        };
        let roster_val = obj
            .get("roster")
            .ok_or_else(|| SyncError::protocol("root_identity_org missing roster"))?;
        out.push(RootIdentityOrganization {
            organization_id: req_non_empty_str(obj, "organizationId", "root_identity_org")?,
            created_at: req_str(obj, "createdAt", "root_identity_org")?,
            is_default_organization: req_bool(obj, "isDefaultOrganization", "root_identity_org")?,
            roster: parse_root_roster(roster_val)?,
            #[cfg(feature = "billing")]
            billing,
        });
    }
    Ok(out)
}

pub(super) fn parse_root_org_summary(value: &Value) -> Result<RootOrganizationSummary, SyncError> {
    let ctx = "root_org_summary";
    let obj = req_obj(value, ctx)?;
    #[cfg(feature = "billing")]
    let billing_status = match opt_str(obj, "billingStatus", ctx)? {
        None => None,
        Some(raw) => Some(
            OrganizationBillingStatus::parse(&raw)
                .ok_or_else(|| SyncError::Protocol(format!("invalid billingStatus '{raw}'")))?,
        ),
    };
    Ok(RootOrganizationSummary {
        organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
        created_at: req_str(obj, "createdAt", ctx)?,
        #[cfg(feature = "billing")]
        billing_status,
    })
}

pub(super) fn parse_root_organizations_page(
    value: &Value,
) -> Result<RootOrganizationsPage, SyncError> {
    let ctx = "root_organizations";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "organizations", ctx)?;
    let organizations = arr
        .iter()
        .map(parse_root_org_summary)
        .collect::<Result<_, _>>()?;
    Ok(RootOrganizationsPage {
        organizations,
        next_cursor: opt_str(root, "nextCursor", ctx)?,
    })
}

pub(super) fn parse_root_organization_detail(
    value: &Value,
) -> Result<RootOrganizationDetail, SyncError> {
    let ctx = "root_org_detail";
    let root = req_obj(value, ctx)?;
    let org_val = root
        .get("organization")
        .ok_or_else(|| SyncError::protocol("root_org_detail missing organization"))?;
    let ov_val = root
        .get("overview")
        .ok_or_else(|| SyncError::protocol("root_org_detail missing overview"))?;
    let ov = req_obj(ov_val, "root_org_overview")?;
    let overview = RootOrganizationOverview {
        admin_group_id: req_non_empty_str(ov, "adminGroupId", "root_org_overview")?,
        member_group_id: req_non_empty_str(ov, "memberGroupId", "root_org_overview")?,
        active_member_count: req_u64(ov, "activeMemberCount", "root_org_overview")?,
        disabled_member_count: req_u64(ov, "disabledMemberCount", "root_org_overview")?,
        sync_paused_member_count: req_u64(ov, "syncPausedMemberCount", "root_org_overview")?,
        open_seat_assignment_count: req_u64(ov, "openSeatAssignmentCount", "root_org_overview")?,
    };
    #[cfg(feature = "billing")]
    let billing = match root.get("billing") {
        None | Some(Value::Null) => None,
        Some(v) => Some(parse_root_billing_detail(v)?),
    };
    #[cfg(feature = "billing")]
    let stripe = match root.get("stripe") {
        None | Some(Value::Null) => None,
        Some(v) => Some(parse_root_stripe_state(v)?),
    };
    #[cfg(feature = "billing")]
    let history = req_array(root, "history", ctx)?
        .iter()
        .map(parse_organization_billing_history_entry)
        .collect::<Result<_, _>>()?;
    Ok(RootOrganizationDetail {
        organization: parse_root_org_summary(org_val)?,
        overview,
        #[cfg(feature = "billing")]
        billing,
        #[cfg(feature = "billing")]
        stripe,
        #[cfg(feature = "billing")]
        history,
    })
}

pub(super) fn parse_root_org_identities_page(
    value: &Value,
) -> Result<RootOrganizationIdentitiesPage, SyncError> {
    let ctx = "root_org_identities";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "identities", ctx)?;
    let mut identities = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = req_obj(item, "root_org_identity")?;
        let id_val = obj
            .get("identity")
            .ok_or_else(|| SyncError::protocol("root_org_identity missing identity"))?;
        let roster_val = obj
            .get("roster")
            .ok_or_else(|| SyncError::protocol("root_org_identity missing roster"))?;
        identities.push(RootOrganizationIdentity {
            identity: parse_root_identity_summary(id_val)?,
            roster: parse_root_roster(roster_val)?,
        });
    }
    Ok(RootOrganizationIdentitiesPage {
        identities,
        next_cursor: opt_str(root, "nextCursor", ctx)?,
    })
}

pub(super) fn parse_root_data_usage_report(
    value: &Value,
) -> Result<RootDataUsageReportPage, SyncError> {
    let ctx = "root_data_usage_report";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "organizations", ctx)?;
    let mut organizations = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = req_obj(item, "root_data_usage_report.item")?;
        let org_val = obj
            .get("organization")
            .ok_or_else(|| SyncError::protocol("data-usage report item missing organization"))?;
        let usage_val = obj
            .get("dataUsage")
            .ok_or_else(|| SyncError::protocol("data-usage report item missing dataUsage"))?;
        organizations.push(RootDataUsageReportEntry {
            organization: parse_root_org_summary(org_val)?,
            data_usage: parse_organization_data_usage(usage_val)?,
        });
    }
    Ok(RootDataUsageReportPage {
        organizations,
        next_cursor: opt_str(root, "nextCursor", ctx)?,
    })
}

#[cfg(feature = "billing")]
pub(super) fn parse_root_org_revenuecat_events(
    value: &Value,
) -> Result<RootOrganizationRevenuecatEventsPage, SyncError> {
    let ctx = "root_org_rc_events";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "events", ctx)?;
    let mut events = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = req_obj(item, "root_org_rc_event")?;
        let role = req_str(obj, "role", "root_org_rc_event")?;
        if role != "target" && role != "source" {
            return Err(SyncError::Protocol(format!(
                "invalid RevenueCat event role '{role}'"
            )));
        }
        events.push(RootOrganizationRevenuecatEvent {
            event: parse_revenuecat_event(item)?,
            role,
        });
    }
    Ok(RootOrganizationRevenuecatEventsPage {
        events,
        next_cursor: opt_str(root, "nextCursor", ctx)?,
    })
}

#[cfg(feature = "billing")]
pub(super) fn parse_root_revenuecat_report(
    value: &Value,
) -> Result<RootRevenuecatEventsReportPage, SyncError> {
    let ctx = "root_rc_report";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "events", ctx)?;
    let events = arr
        .iter()
        .map(parse_revenuecat_event)
        .collect::<Result<_, _>>()?;
    Ok(RootRevenuecatEventsReportPage {
        events,
        next_cursor: opt_str(root, "nextCursor", ctx)?,
    })
}

pub(super) fn parse_root_audit_events(value: &Value) -> Result<RootAuditEventsPage, SyncError> {
    let ctx = "root_audit_events";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "events", ctx)?;
    let mut events = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = req_obj(item, "root_audit_event")?;
        let actor_fp = opt_non_empty_str(obj, "actorSigningKeyFingerprint", "root_audit_event")?;
        if let Some(fp) = actor_fp.as_deref()
            && !is_sha256_hex(fp)
        {
            return Err(SyncError::protocol(
                "root_audit_event.actorSigningKeyFingerprint must be 64-hex",
            ));
        }
        events.push(RootAuditEvent {
            id: req_non_empty_str(obj, "id", "root_audit_event")?,
            action: req_non_empty_str(obj, "action", "root_audit_event")?,
            actor_user_id: opt_non_empty_str(obj, "actorUserId", "root_audit_event")?,
            actor_signing_key_fingerprint: actor_fp,
            filter: opt_str(obj, "filter", "root_audit_event")?,
            occurred_at: req_str(obj, "occurredAt", "root_audit_event")?,
            source_ip_address: opt_str(obj, "sourceIpAddress", "root_audit_event")?,
            target_organization_id: opt_non_empty_str(
                obj,
                "targetOrganizationId",
                "root_audit_event",
            )?,
            target_user_id: opt_non_empty_str(obj, "targetUserId", "root_audit_event")?,
        });
    }
    Ok(RootAuditEventsPage {
        events,
        next_cursor: opt_str(root, "nextCursor", ctx)?,
        operator_organization_id: opt_non_empty_str(root, "operatorOrganizationId", ctx)?,
    })
}

#[cfg(feature = "billing")]
#[inline(never)]
fn parse_root_billing_summary(value: &Value) -> Result<RootOrganizationBillingSummary, SyncError> {
    let ctx = "root_billing_summary";
    let obj = req_obj(value, ctx)?;
    let raw_status = req_str(obj, "status", ctx)?;
    let status = OrganizationBillingStatus::parse(&raw_status).ok_or_else(|| {
        SyncError::Protocol(format!("invalid root billing status '{raw_status}'"))
    })?;
    Ok(RootOrganizationBillingSummary {
        status,
        seat_count: req_u64(obj, "seatCount", ctx)?,
        provider: opt_str(obj, "provider", ctx)?,
        trial_ends_at: opt_str(obj, "trialEndsAt", ctx)?,
        current_period_ends_at: opt_str(obj, "currentPeriodEndsAt", ctx)?,
        disabled_at: opt_str(obj, "disabledAt", ctx)?,
        purge_after: opt_str(obj, "purgeAfter", ctx)?,
        purged_at: opt_str(obj, "purgedAt", ctx)?,
    })
}

#[cfg(feature = "billing")]
#[inline(never)]
fn parse_root_billing_detail(value: &Value) -> Result<RootOrganizationBillingDetail, SyncError> {
    let ctx = "root_billing_detail";
    let obj = req_obj(value, ctx)?;
    Ok(RootOrganizationBillingDetail {
        summary: parse_root_billing_summary(value)?,
        current_period_starts_at: opt_str(obj, "currentPeriodStartsAt", ctx)?,
        provider_customer_id: opt_str(obj, "providerCustomerId", ctx)?,
        provider_subscription_id: opt_str(obj, "providerSubscriptionId", ctx)?,
        provider_product_id: opt_str(obj, "providerProductId", ctx)?,
        provider_transaction_id: opt_str(obj, "providerTransactionId", ctx)?,
        entitlement_id: opt_str(obj, "entitlementId", ctx)?,
        purge_started_at: opt_str(obj, "purgeStartedAt", ctx)?,
        created_at: req_str(obj, "createdAt", ctx)?,
        updated_at: req_str(obj, "updatedAt", ctx)?,
    })
}

#[cfg(feature = "billing")]
#[inline(never)]
fn parse_root_stripe_state(value: &Value) -> Result<RootOrganizationStripeState, SyncError> {
    let ctx = "root_org_stripe";
    let obj = req_obj(value, ctx)?;
    Ok(RootOrganizationStripeState {
        customer_id: opt_str(obj, "customerId", ctx)?,
        subscription_id: opt_str(obj, "subscriptionId", ctx)?,
        subscription_item_id: opt_str(obj, "subscriptionItemId", ctx)?,
        price_id: opt_str(obj, "priceId", ctx)?,
        last_invoice_id: opt_str(obj, "lastInvoiceId", ctx)?,
        desired_paid_capacity: req_u64(obj, "desiredPaidCapacity", ctx)?,
        desired_renewal_quantity: req_u64(obj, "desiredRenewalQuantity", ctx)?,
        applied_paid_capacity: req_u64(obj, "appliedPaidCapacity", ctx)?,
        observed_quantity: opt_u64(obj, "observedQuantity", ctx)?,
        last_synced_at: opt_str(obj, "lastSyncedAt", ctx)?,
        next_attempt_at: opt_str(obj, "nextAttemptAt", ctx)?,
        attempt_count: req_u64(obj, "attemptCount", ctx)?,
        last_error: opt_str(obj, "lastError", ctx)?,
    })
}

#[cfg(feature = "billing")]
fn parse_revenuecat_event(value: &Value) -> Result<RootRevenuecatEvent, SyncError> {
    let ctx = "root_revenuecat_event";
    let obj = req_obj(value, ctx)?;
    Ok(RootRevenuecatEvent {
        id: req_non_empty_str(obj, "id", ctx)?,
        event_id: req_non_empty_str(obj, "eventId", ctx)?,
        event_type: req_non_empty_str(obj, "eventType", ctx)?,
        outcome: req_non_empty_str(obj, "outcome", ctx)?,
        app_user_id: req_str(obj, "appUserId", ctx)?,
        organization_id: opt_non_empty_str(obj, "organizationId", ctx)?,
        source_organization_id: opt_non_empty_str(obj, "sourceOrganizationId", ctx)?,
        store: opt_str(obj, "store", ctx)?,
        environment: opt_str(obj, "environment", ctx)?,
        product_id: opt_str(obj, "productId", ctx)?,
        period_type: opt_str(obj, "periodType", ctx)?,
        transaction_id: opt_str(obj, "transactionId", ctx)?,
        original_transaction_id: opt_str(obj, "originalTransactionId", ctx)?,
        currency: opt_str(obj, "currency", ctx)?,
        price_in_purchased_currency_minor: opt_i64(obj, "priceInPurchasedCurrencyMinor", ctx)?,
        purchased_at: opt_str(obj, "purchasedAt", ctx)?,
        expiration_at: opt_str(obj, "expirationAt", ctx)?,
        event_timestamp: req_str(obj, "eventTimestamp", ctx)?,
        created_at: req_str(obj, "createdAt", ctx)?,
    })
}
