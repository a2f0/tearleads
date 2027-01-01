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
use super::root_wire::opt_value;
use super::root_wire::{parse_page, read_strings, req_value, req_word};
use super::wire::{JsonObjReader, opt_non_empty_str, req_array, req_non_empty_str, req_obj};
#[cfg(feature = "billing")]
use super::wire::{map_json_array, opt_str, req_str};
use crate::sync::{SyncError, is_sha256_hex};

pub(super) fn parse_root_roster(value: &Value) -> Result<RootRosterEntry, SyncError> {
    let ctx = "root_roster";
    let obj = req_obj(value, ctx)?;
    let status = req_word(
        obj,
        "status",
        ctx,
        &["active", "disabled"],
        "root roster status",
    )?;
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootRosterEntry {
        status,
        holds_seat: r.req_bool("holdsSeat"),
        joined_at: r.req_str("joinedAt"),
        disabled_at: r.opt_str("disabledAt"),
        sync_paused_at: r.opt_str("syncPausedAt"),
    };
    r.finish(rec)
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
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootIdentitySummary {
        user_id: r.req_non_empty_str("userId"),
        default_organization_id: r.req_non_empty_str("defaultOrganizationId"),
        signing_key_fingerprint: fp,
        is_root: r.req_bool("isRoot"),
        created_at: r.req_str("createdAt"),
        last_active_at: r.opt_str("lastActiveAt"),
        registration_source_ip_address: r.opt_str("registrationSourceIpAddress"),
        suspended_at: r.opt_str("suspendedAt"),
    };
    r.finish(rec)
}

pub(super) fn parse_root_identity_suspension(
    value: &Value,
) -> Result<RootIdentitySummary, SyncError> {
    let root = req_obj(value, "root_identity_suspension")?;
    parse_root_identity_summary(req_value(root, "identity", "suspension response")?)
}

pub(super) fn parse_root_identities_page(value: &Value) -> Result<RootIdentitiesPage, SyncError> {
    let (identities, next_cursor) = parse_page(
        value,
        "root_identities",
        "identities",
        parse_root_identity_summary,
    )?;
    Ok(RootIdentitiesPage {
        identities,
        next_cursor,
    })
}

pub(super) fn parse_root_identity_detail(value: &Value) -> Result<RootIdentityDetail, SyncError> {
    let ctx = "root_identity_detail";
    let root = req_obj(value, ctx)?;
    let id_val = req_value(root, "identity", "root_identity_detail")?;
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
        let ip_addresses = read_strings(
            ips_arr,
            |ip| !ip.is_empty(),
            "ipAddresses must contain non-empty strings",
        )?;
        let mut r = JsonObjReader::new(obj, "root_identity_session");
        let rec = RootIdentitySession {
            id: sid,
            created_at: r.req_str("createdAt"),
            last_active_at: r.req_str("lastActiveAt"),
            ip_addresses,
            last_active_ip: r.opt_non_empty_str("lastActiveIp"),
            signing_key_fingerprint: r.req_str("signingKeyFingerprint"),
        };
        sessions.push(r.finish(rec)?);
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
        let billing = opt_value(obj, "billing", parse_root_billing_summary)?;
        let roster_val = req_value(obj, "roster", "root_identity_org")?;
        let mut r = JsonObjReader::new(obj, "root_identity_org");
        let organization_id = r.req_non_empty_str("organizationId");
        let created_at = r.req_str("createdAt");
        let is_default_organization = r.req_bool("isDefaultOrganization");
        r.check()?;
        out.push(RootIdentityOrganization {
            organization_id,
            created_at,
            is_default_organization,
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
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootOrganizationSummary {
        organization_id: r.req_non_empty_str("organizationId"),
        created_at: r.req_str("createdAt"),
        #[cfg(feature = "billing")]
        billing_status,
    };
    r.finish(rec)
}

pub(super) fn parse_root_organizations_page(
    value: &Value,
) -> Result<RootOrganizationsPage, SyncError> {
    let (organizations, next_cursor) = parse_page(
        value,
        "root_organizations",
        "organizations",
        parse_root_org_summary,
    )?;
    Ok(RootOrganizationsPage {
        organizations,
        next_cursor,
    })
}

pub(super) fn parse_root_organization_detail(
    value: &Value,
) -> Result<RootOrganizationDetail, SyncError> {
    let ctx = "root_org_detail";
    let root = req_obj(value, ctx)?;
    let org_val = req_value(root, "organization", "root_org_detail")?;
    let ov_val = req_value(root, "overview", "root_org_detail")?;
    let ov = req_obj(ov_val, "root_org_overview")?;
    let mut ov_r = JsonObjReader::new(ov, "root_org_overview");
    let overview = RootOrganizationOverview {
        admin_group_id: ov_r.req_non_empty_str("adminGroupId"),
        member_group_id: ov_r.req_non_empty_str("memberGroupId"),
        active_member_count: ov_r.req_u64("activeMemberCount"),
        disabled_member_count: ov_r.req_u64("disabledMemberCount"),
        sync_paused_member_count: ov_r.req_u64("syncPausedMemberCount"),
        open_seat_assignment_count: ov_r.req_u64("openSeatAssignmentCount"),
    };
    let overview = ov_r.finish(overview)?;
    #[cfg(feature = "billing")]
    let billing = opt_value(root, "billing", parse_root_billing_detail)?;
    #[cfg(feature = "billing")]
    let stripe = opt_value(root, "stripe", parse_root_stripe_state)?;
    #[cfg(feature = "billing")]
    let history = map_json_array(
        req_array(root, "history", ctx)?,
        parse_organization_billing_history_entry,
    )?;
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

fn parse_root_org_identity(value: &Value) -> Result<RootOrganizationIdentity, SyncError> {
    let obj = req_obj(value, "root_org_identity")?;
    let id_val = req_value(obj, "identity", "root_org_identity")?;
    let roster_val = req_value(obj, "roster", "root_org_identity")?;
    Ok(RootOrganizationIdentity {
        identity: parse_root_identity_summary(id_val)?,
        roster: parse_root_roster(roster_val)?,
    })
}

pub(super) fn parse_root_org_identities_page(
    value: &Value,
) -> Result<RootOrganizationIdentitiesPage, SyncError> {
    let (identities, next_cursor) = parse_page(
        value,
        "root_org_identities",
        "identities",
        parse_root_org_identity,
    )?;
    Ok(RootOrganizationIdentitiesPage {
        identities,
        next_cursor,
    })
}

fn parse_root_data_usage_entry(value: &Value) -> Result<RootDataUsageReportEntry, SyncError> {
    let obj = req_obj(value, "root_data_usage_report.item")?;
    let org_val = req_value(obj, "organization", "data-usage report item")?;
    let usage_val = req_value(obj, "dataUsage", "data-usage report item")?;
    Ok(RootDataUsageReportEntry {
        organization: parse_root_org_summary(org_val)?,
        data_usage: parse_organization_data_usage(usage_val)?,
    })
}

pub(super) fn parse_root_data_usage_report(
    value: &Value,
) -> Result<RootDataUsageReportPage, SyncError> {
    let (organizations, next_cursor) = parse_page(
        value,
        "root_data_usage_report",
        "organizations",
        parse_root_data_usage_entry,
    )?;
    Ok(RootDataUsageReportPage {
        organizations,
        next_cursor,
    })
}

#[cfg(feature = "billing")]
fn parse_root_org_revenuecat_event(
    value: &Value,
) -> Result<RootOrganizationRevenuecatEvent, SyncError> {
    let obj = req_obj(value, "root_org_rc_event")?;
    let role = req_word(
        obj,
        "role",
        "root_org_rc_event",
        &["target", "source"],
        "RevenueCat event role",
    )?;
    Ok(RootOrganizationRevenuecatEvent {
        event: parse_revenuecat_event(value)?,
        role,
    })
}

#[cfg(feature = "billing")]
pub(super) fn parse_root_org_revenuecat_events(
    value: &Value,
) -> Result<RootOrganizationRevenuecatEventsPage, SyncError> {
    let (events, next_cursor) = parse_page(
        value,
        "root_org_rc_events",
        "events",
        parse_root_org_revenuecat_event,
    )?;
    Ok(RootOrganizationRevenuecatEventsPage {
        events,
        next_cursor,
    })
}

#[cfg(feature = "billing")]
pub(super) fn parse_root_revenuecat_report(
    value: &Value,
) -> Result<RootRevenuecatEventsReportPage, SyncError> {
    let (events, next_cursor) =
        parse_page(value, "root_rc_report", "events", parse_revenuecat_event)?;
    Ok(RootRevenuecatEventsReportPage {
        events,
        next_cursor,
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
        let mut r = JsonObjReader::new(obj, "root_audit_event");
        let rec = RootAuditEvent {
            id: r.req_non_empty_str("id"),
            action: r.req_non_empty_str("action"),
            actor_user_id: r.opt_non_empty_str("actorUserId"),
            actor_signing_key_fingerprint: actor_fp,
            filter: r.opt_str("filter"),
            occurred_at: r.req_str("occurredAt"),
            source_ip_address: r.opt_str("sourceIpAddress"),
            target_organization_id: r.opt_non_empty_str("targetOrganizationId"),
            target_user_id: r.opt_non_empty_str("targetUserId"),
        };
        events.push(r.finish(rec)?);
    }
    let mut r = JsonObjReader::new(root, ctx);
    let rec = RootAuditEventsPage {
        events,
        next_cursor: r.opt_str("nextCursor"),
        operator_organization_id: r.opt_non_empty_str("operatorOrganizationId"),
    };
    r.finish(rec)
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
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootOrganizationBillingSummary {
        status,
        seat_count: r.req_u64("seatCount"),
        provider: r.opt_str("provider"),
        trial_ends_at: r.opt_str("trialEndsAt"),
        current_period_ends_at: r.opt_str("currentPeriodEndsAt"),
        disabled_at: r.opt_str("disabledAt"),
        purge_after: r.opt_str("purgeAfter"),
        purged_at: r.opt_str("purgedAt"),
    };
    r.finish(rec)
}

#[cfg(feature = "billing")]
#[inline(never)]
fn parse_root_billing_detail(value: &Value) -> Result<RootOrganizationBillingDetail, SyncError> {
    let ctx = "root_billing_detail";
    let obj = req_obj(value, ctx)?;
    let summary = parse_root_billing_summary(value)?;
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootOrganizationBillingDetail {
        summary,
        current_period_starts_at: r.opt_str("currentPeriodStartsAt"),
        provider_customer_id: r.opt_str("providerCustomerId"),
        provider_subscription_id: r.opt_str("providerSubscriptionId"),
        provider_product_id: r.opt_str("providerProductId"),
        provider_transaction_id: r.opt_str("providerTransactionId"),
        entitlement_id: r.opt_str("entitlementId"),
        purge_started_at: r.opt_str("purgeStartedAt"),
        created_at: r.req_str("createdAt"),
        updated_at: r.req_str("updatedAt"),
    };
    r.finish(rec)
}

#[cfg(feature = "billing")]
#[inline(never)]
fn parse_root_stripe_state(value: &Value) -> Result<RootOrganizationStripeState, SyncError> {
    let ctx = "root_org_stripe";
    let obj = req_obj(value, ctx)?;
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootOrganizationStripeState {
        customer_id: r.opt_str("customerId"),
        subscription_id: r.opt_str("subscriptionId"),
        subscription_item_id: r.opt_str("subscriptionItemId"),
        price_id: r.opt_str("priceId"),
        last_invoice_id: r.opt_str("lastInvoiceId"),
        desired_paid_capacity: r.req_u64("desiredPaidCapacity"),
        desired_renewal_quantity: r.req_u64("desiredRenewalQuantity"),
        applied_paid_capacity: r.req_u64("appliedPaidCapacity"),
        observed_quantity: r.opt_u64("observedQuantity"),
        last_synced_at: r.opt_str("lastSyncedAt"),
        next_attempt_at: r.opt_str("nextAttemptAt"),
        attempt_count: r.req_u64("attemptCount"),
        last_error: r.opt_str("lastError"),
    };
    r.finish(rec)
}

#[cfg(feature = "billing")]
fn parse_revenuecat_event(value: &Value) -> Result<RootRevenuecatEvent, SyncError> {
    let ctx = "root_revenuecat_event";
    let obj = req_obj(value, ctx)?;
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootRevenuecatEvent {
        id: r.req_non_empty_str("id"),
        event_id: r.req_non_empty_str("eventId"),
        event_type: r.req_non_empty_str("eventType"),
        outcome: r.req_non_empty_str("outcome"),
        app_user_id: r.req_str("appUserId"),
        organization_id: r.opt_non_empty_str("organizationId"),
        source_organization_id: r.opt_non_empty_str("sourceOrganizationId"),
        store: r.opt_str("store"),
        environment: r.opt_str("environment"),
        product_id: r.opt_str("productId"),
        period_type: r.opt_str("periodType"),
        transaction_id: r.opt_str("transactionId"),
        original_transaction_id: r.opt_str("originalTransactionId"),
        currency: r.opt_str("currency"),
        price_in_purchased_currency_minor: r.opt_i64("priceInPurchasedCurrencyMinor"),
        purchased_at: r.opt_str("purchasedAt"),
        expiration_at: r.opt_str("expirationAt"),
        event_timestamp: r.req_str("eventTimestamp"),
        created_at: r.req_str("createdAt"),
    };
    r.finish(rec)
}
