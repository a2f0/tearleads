//! Strict JSON parsers and RFC-3339 timestamp helper for organization billing.

use serde_json::Value;

use super::org_billing_types::{
    OrganizationBilling, OrganizationBillingHistory, OrganizationBillingHistoryEntry,
    OrganizationBillingStatus, OrganizationBillingSubscriptionSource,
    OrganizationNativePurchaseEligibility, OrganizationNativePurchaseIneligibilityReason,
    StripeSyncOption, SyncBillingTierId,
};
use super::wire::{
    JsonObjReader, opt_name, opt_u64, req_bool, req_list, req_name, req_obj, req_str, req_u64,
};
use crate::sync::SyncError;

pub(super) fn parse_organization_billing(value: &Value) -> Result<OrganizationBilling, SyncError> {
    let ctx = "org_billing";
    let root = req_obj(value, ctx)?;
    let status = req_name(root, "status", ctx, OrganizationBillingStatus::parse)?;
    let assigned_seat_count = req_u64(root, "assignedSeatCount", ctx)?;
    let assigned_user_ids = req_list(root, "assignedUserIds", ctx, |item| {
        let user_id = item.as_str().filter(|text| !text.is_empty());
        user_id
            .map(str::to_owned)
            .ok_or_else(|| SyncError::protocol("assignedUserIds entries must be non-empty"))
    })?;
    if assigned_seat_count != u64::try_from(assigned_user_ids.len()).unwrap_or(u64::MAX) {
        return Err(SyncError::protocol(
            "org_billing assignedSeatCount must match assignedUserIds length",
        ));
    }
    let provider = opt_name(root, "provider", ctx, |raw| one_of(raw, &["revenuecat"]))?;
    let subscription_source = opt_name(
        root,
        "subscriptionSource",
        ctx,
        OrganizationBillingSubscriptionSource::parse,
    )?;
    let pending_seat_count = opt_u64(root, "pendingSeatCount", ctx)?;
    if pending_seat_count == Some(0) {
        return Err(SyncError::protocol("pendingSeatCount must be >= 1"));
    }
    let mut r = JsonObjReader::new(root, ctx);
    let rec = OrganizationBilling {
        organization_id: r.req_str("organizationId"),
        active_member_count: r.req_u64("activeMemberCount"),
        assigned_seat_count,
        assigned_user_ids,
        current_user_has_sync_seat: r.req_bool("currentUserHasSyncSeat"),
        status,
        trial_ends_at: r.opt_str("trialEndsAt"),
        provider,
        can_cancel_directly: r.req_bool("canCancelDirectly"),
        subscription_source,
        current_period_starts_at: r.opt_str("currentPeriodStartsAt"),
        current_period_ends_at: r.opt_str("currentPeriodEndsAt"),
        seat_count: r.req_u64("seatCount"),
        pending_seat_count,
        disabled_at: r.opt_str("disabledAt"),
        purge_after: r.opt_str("purgeAfter"),
    };
    r.finish(rec)
}

pub(super) fn parse_organization_billing_history(
    value: &Value,
) -> Result<OrganizationBillingHistory, SyncError> {
    let ctx = "org_billing_history";
    let root = req_obj(value, ctx)?;
    let entries = req_list(
        root,
        "entries",
        ctx,
        parse_organization_billing_history_entry,
    )?;
    Ok(OrganizationBillingHistory {
        organization_id: req_str(root, "organizationId", ctx)?,
        entries,
    })
}

pub(crate) fn parse_organization_billing_history_entry(
    item: &Value,
) -> Result<OrganizationBillingHistoryEntry, SyncError> {
    let ctx = "org_billing_history.entry";
    let obj = req_obj(item, ctx)?;
    let category = req_name(obj, "category", ctx, |raw| {
        one_of(raw, &["lifecycle", "seat", "invoice"])
    })?;
    let provider = req_name(obj, "provider", ctx, |raw| {
        one_of(raw, &["revenuecat", "stripe", "internal"])
    })?;
    let outcome = req_name(obj, "outcome", ctx, |raw| {
        one_of(raw, &["applied", "ignored"])
    })?;
    let environment = opt_name(obj, "environment", ctx, |raw| {
        one_of(raw, &["sandbox", "production"])
    })?;
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = OrganizationBillingHistoryEntry {
        id: r.req_str("id"),
        category,
        provider,
        environment,
        event_type: r.req_str("eventType"),
        outcome,
        occurred_at: r.req_str("occurredAt"),
        product_id: r.opt_str("productId"),
        transaction_id: r.opt_str("transactionId"),
        invoice_id: r.opt_str("invoiceId"),
        subscription_id: r.opt_str("subscriptionId"),
        billing_reason: r.opt_str("billingReason"),
        seat_count: r.opt_u64("seatCount"),
        seat_delta: r.opt_i64("seatDelta"),
        active_seat_count: r.opt_u64("activeSeatCount"),
        price_id: r.opt_str("priceId"),
        unit_amount: r.opt_u64("unitAmount"),
        currency: r.opt_str("currency"),
        interval: r.opt_str("interval"),
        interval_count: r.opt_u64("intervalCount"),
        total_amount: r.opt_u64("totalAmount"),
        total_currency: r.opt_str("totalCurrency"),
        period_starts_at: r.opt_str("periodStartsAt"),
        period_ends_at: r.opt_str("periodEndsAt"),
    };
    r.finish(rec)
}

pub(super) fn parse_native_eligibility(
    value: &Value,
) -> Result<OrganizationNativePurchaseEligibility, SyncError> {
    let ctx = "native_purchase_eligibility";
    let root = req_obj(value, ctx)?;
    let eligible = req_bool(root, "eligible", ctx)?;
    let reason = opt_name(
        root,
        "reason",
        ctx,
        OrganizationNativePurchaseIneligibilityReason::parse,
    )?;
    match (eligible, reason) {
        (true, None) => Ok(OrganizationNativePurchaseEligibility::Eligible),
        (false, Some(reason)) => Ok(OrganizationNativePurchaseEligibility::Ineligible(reason)),
        _ => Err(SyncError::protocol(
            "native eligibility violated eligible/reason invariant",
        )),
    }
}

pub(super) fn parse_stripe_options(value: &Value) -> Result<Vec<StripeSyncOption>, SyncError> {
    let ctx = "stripe_checkout_options";
    let root = req_obj(value, ctx)?;
    req_list(root, "options", ctx, |item| {
        let obj = req_obj(item, "stripe_checkout_options.item")?;
        let tier_id = req_name(obj, "tierId", ctx, SyncBillingTierId::parse)?;
        let seat_limit = req_u64(obj, "seatLimit", ctx)?;
        if seat_limit == 0 {
            return Err(SyncError::protocol("Stripe option seatLimit must be >= 1"));
        }
        let mut r = JsonObjReader::new(obj, ctx);
        let opt = StripeSyncOption {
            tier_id,
            seat_limit,
            price_id: r.req_non_empty_str("priceId"),
            product_name: r.req_non_empty_str("productName"),
            currency: r.req_non_empty_str("currency"),
            unit_amount: r.opt_i64("unitAmount"),
            interval: r.opt_str("interval"),
            interval_count: r.opt_u64("intervalCount"),
        };
        r.finish(opt)
    })
}

/// The text of `raw`, if it is one of `known`.
fn one_of(raw: &str, known: &[&str]) -> Option<String> {
    known.contains(&raw).then(|| raw.to_owned())
}

/// Parses an RFC-3339 UTC (`YYYY-MM-DDTHH:MM:SS[.fff]Z` or `±HH:MM`) timestamp
/// into Unix epoch milliseconds.
pub(crate) fn parse_iso_ms(raw: &str) -> Option<i64> {
    let bytes = raw.as_bytes();
    if bytes.len() < 20 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let sep = *bytes.get(10)?;
    if sep != b'T' && sep != b't' && sep != b' ' {
        return None;
    }
    if bytes.get(13) != Some(&b':') || bytes.get(16) != Some(&b':') {
        return None;
    }
    let year = parse_ascii_digits_i64(raw.get(0..4)?)?;
    let month = parse_ascii_digits_u32(raw.get(5..7)?)?;
    let day = parse_ascii_digits_u32(raw.get(8..10)?)?;
    let hour = parse_ascii_digits_i64(raw.get(11..13)?)?;
    let min = parse_ascii_digits_i64(raw.get(14..16)?)?;
    let sec = parse_ascii_digits_i64(raw.get(17..19)?)?;
    if !(1..=12).contains(&month)
        || day == 0
        || day > days_in_month(year, month)
        || hour > 23
        || min > 59
        || sec > 59
    {
        return None;
    }
    let mut rest = raw.get(19..)?;
    let millis: i64 = if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if frac_len == 0 {
            return None;
        }
        let frac = after_dot.get(..frac_len)?;
        rest = after_dot.get(frac_len..)?;
        let padded = match frac.len() {
            1 => format!("{frac}00"),
            2 => format!("{frac}0"),
            _ => frac.get(..3)?.to_owned(),
        };
        padded.parse().ok()?
    } else {
        0
    };
    let tz_offset_secs: i64 = if rest == "Z" || rest == "z" {
        0
    } else {
        let sign: i64 = match rest.as_bytes().first()? {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        if rest.len() != 6 || rest.as_bytes().get(3) != Some(&b':') {
            return None;
        }
        let oh = parse_ascii_digits_i64(rest.get(1..3)?)?;
        let om = parse_ascii_digits_i64(rest.get(4..6)?)?;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    };
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3600 + min * 60 + sec - tz_offset_secs;
    Some(secs * 1000 + millis)
}

fn parse_ascii_digits_i64(slice: &str) -> Option<i64> {
    if !slice.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    slice.parse().ok()
}

fn parse_ascii_digits_u32(slice: &str) -> Option<u32> {
    if !slice.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    slice.parse().ok()
}

const fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

const fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}
