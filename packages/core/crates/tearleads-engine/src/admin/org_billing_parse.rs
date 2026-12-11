//! Strict JSON parsers and RFC-3339 timestamp helper for organization billing.

use serde_json::Value;

use super::org_billing_types::{
    OrganizationBilling, OrganizationBillingHistory, OrganizationBillingHistoryEntry,
    OrganizationBillingStatus, OrganizationBillingSubscriptionSource,
    OrganizationNativePurchaseEligibility, OrganizationNativePurchaseIneligibilityReason,
    StripeSyncOption, SyncBillingTierId,
};
use super::wire::{
    opt_i64, opt_str, opt_u64, req_array, req_bool, req_non_empty_str, req_obj, req_str, req_u64,
};
use crate::sync::SyncError;

pub(super) fn parse_organization_billing(value: &Value) -> Result<OrganizationBilling, SyncError> {
    let ctx = "org_billing";
    let root = req_obj(value, ctx)?;
    let status_raw = req_str(root, "status", ctx)?;
    let status = OrganizationBillingStatus::parse(&status_raw)
        .ok_or_else(|| SyncError::Protocol(format!("invalid billing status '{status_raw}'")))?;
    let assigned_seat_count = req_u64(root, "assignedSeatCount", ctx)?;
    let assigned_arr = req_array(root, "assignedUserIds", ctx)?;
    let mut assigned_user_ids = Vec::with_capacity(assigned_arr.len());
    for item in assigned_arr {
        let uid = item.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::Protocol("assignedUserIds entries must be non-empty".to_owned())
        })?;
        assigned_user_ids.push(uid.to_owned());
    }
    if assigned_seat_count != u64::try_from(assigned_user_ids.len()).unwrap_or(u64::MAX) {
        return Err(SyncError::Protocol(
            "org_billing assignedSeatCount must match assignedUserIds length".to_owned(),
        ));
    }
    let provider = opt_str(root, "provider", ctx)?;
    if let Some(p) = provider.as_deref()
        && p != "revenuecat"
    {
        return Err(SyncError::Protocol(format!(
            "invalid billing provider '{p}'"
        )));
    }
    let subscription_source = match opt_str(root, "subscriptionSource", ctx)? {
        None => None,
        Some(raw) => Some(
            OrganizationBillingSubscriptionSource::parse(&raw).ok_or_else(|| {
                SyncError::Protocol(format!("invalid subscriptionSource '{raw}'"))
            })?,
        ),
    };
    let pending_seat_count = opt_u64(root, "pendingSeatCount", ctx)?;
    if pending_seat_count == Some(0) {
        return Err(SyncError::Protocol(
            "pendingSeatCount must be >= 1".to_owned(),
        ));
    }
    Ok(OrganizationBilling {
        organization_id: req_str(root, "organizationId", ctx)?,
        active_member_count: req_u64(root, "activeMemberCount", ctx)?,
        assigned_seat_count,
        assigned_user_ids,
        current_user_has_sync_seat: req_bool(root, "currentUserHasSyncSeat", ctx)?,
        status,
        trial_ends_at: opt_str(root, "trialEndsAt", ctx)?,
        provider,
        can_cancel_directly: req_bool(root, "canCancelDirectly", ctx)?,
        subscription_source,
        current_period_starts_at: opt_str(root, "currentPeriodStartsAt", ctx)?,
        current_period_ends_at: opt_str(root, "currentPeriodEndsAt", ctx)?,
        seat_count: req_u64(root, "seatCount", ctx)?,
        pending_seat_count,
        disabled_at: opt_str(root, "disabledAt", ctx)?,
        purge_after: opt_str(root, "purgeAfter", ctx)?,
    })
}

pub(super) fn parse_organization_billing_history(
    value: &Value,
) -> Result<OrganizationBillingHistory, SyncError> {
    let ctx = "org_billing_history";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "entries", ctx)?;
    let mut entries = Vec::with_capacity(arr.len());
    for item in arr {
        entries.push(parse_organization_billing_history_entry(item)?);
    }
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
    let category = req_str(obj, "category", ctx)?;
    if !matches!(category.as_str(), "lifecycle" | "seat" | "invoice") {
        return Err(SyncError::Protocol(format!(
            "invalid billing history category '{category}'"
        )));
    }
    let provider = req_str(obj, "provider", ctx)?;
    if !matches!(provider.as_str(), "revenuecat" | "stripe" | "internal") {
        return Err(SyncError::Protocol(format!(
            "invalid billing history provider '{provider}'"
        )));
    }
    let outcome = req_str(obj, "outcome", ctx)?;
    if !matches!(outcome.as_str(), "applied" | "ignored") {
        return Err(SyncError::Protocol(format!(
            "invalid billing history outcome '{outcome}'"
        )));
    }
    let environment = opt_str(obj, "environment", ctx)?;
    if let Some(env) = environment.as_deref()
        && !matches!(env, "sandbox" | "production")
    {
        return Err(SyncError::Protocol(format!(
            "invalid billing history environment '{env}'"
        )));
    }
    Ok(OrganizationBillingHistoryEntry {
        id: req_str(obj, "id", ctx)?,
        category,
        provider,
        environment,
        event_type: req_str(obj, "eventType", ctx)?,
        outcome,
        occurred_at: req_str(obj, "occurredAt", ctx)?,
        product_id: opt_str(obj, "productId", ctx)?,
        transaction_id: opt_str(obj, "transactionId", ctx)?,
        invoice_id: opt_str(obj, "invoiceId", ctx)?,
        subscription_id: opt_str(obj, "subscriptionId", ctx)?,
        billing_reason: opt_str(obj, "billingReason", ctx)?,
        seat_count: opt_u64(obj, "seatCount", ctx)?,
        seat_delta: opt_i64(obj, "seatDelta", ctx)?,
        active_seat_count: opt_u64(obj, "activeSeatCount", ctx)?,
        price_id: opt_str(obj, "priceId", ctx)?,
        unit_amount: opt_u64(obj, "unitAmount", ctx)?,
        currency: opt_str(obj, "currency", ctx)?,
        interval: opt_str(obj, "interval", ctx)?,
        interval_count: opt_u64(obj, "intervalCount", ctx)?,
        total_amount: opt_u64(obj, "totalAmount", ctx)?,
        total_currency: opt_str(obj, "totalCurrency", ctx)?,
        period_starts_at: opt_str(obj, "periodStartsAt", ctx)?,
        period_ends_at: opt_str(obj, "periodEndsAt", ctx)?,
    })
}

pub(super) fn parse_native_eligibility(
    value: &Value,
) -> Result<OrganizationNativePurchaseEligibility, SyncError> {
    let ctx = "native_purchase_eligibility";
    let root = req_obj(value, ctx)?;
    let eligible = req_bool(root, "eligible", ctx)?;
    let reason = opt_str(root, "reason", ctx)?;
    match (eligible, reason) {
        (true, None) => Ok(OrganizationNativePurchaseEligibility::Eligible),
        (false, Some(raw)) => {
            let parsed =
                OrganizationNativePurchaseIneligibilityReason::parse(&raw).ok_or_else(|| {
                    SyncError::Protocol(format!("invalid ineligibility reason '{raw}'"))
                })?;
            Ok(OrganizationNativePurchaseEligibility::Ineligible(parsed))
        }
        _ => Err(SyncError::Protocol(
            "native eligibility violated eligible/reason invariant".to_owned(),
        )),
    }
}

pub(super) fn parse_stripe_options(value: &Value) -> Result<Vec<StripeSyncOption>, SyncError> {
    let ctx = "stripe_checkout_options";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "options", ctx)?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = req_obj(item, "stripe_checkout_options.item")?;
        let tier_raw = req_str(obj, "tierId", ctx)?;
        let tier_id = SyncBillingTierId::parse(&tier_raw)
            .ok_or_else(|| SyncError::Protocol(format!("invalid Stripe tierId '{tier_raw}'")))?;
        let seat_limit = req_u64(obj, "seatLimit", ctx)?;
        if seat_limit == 0 {
            return Err(SyncError::Protocol(
                "Stripe option seatLimit must be >= 1".to_owned(),
            ));
        }
        out.push(StripeSyncOption {
            tier_id,
            seat_limit,
            price_id: req_non_empty_str(obj, "priceId", ctx)?,
            product_name: req_non_empty_str(obj, "productName", ctx)?,
            currency: req_non_empty_str(obj, "currency", ctx)?,
            unit_amount: opt_i64(obj, "unitAmount", ctx)?,
            interval: opt_str(obj, "interval", ctx)?,
            interval_count: opt_u64(obj, "intervalCount", ctx)?,
        });
    }
    Ok(out)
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
