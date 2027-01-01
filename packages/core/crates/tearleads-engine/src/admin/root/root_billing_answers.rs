//! The forms of what hosted billing adds to the answers of `/root`.

use super::org_billing_parse::parse_organization_billing_history_entry;
use super::root_wire::Field::{
    self, Count, Flag, List, Name, OptCount, OptInteger, OptName, OptText, OptWord, Text, Word,
    Words,
};
use super::root_wire::Shape::{self, Both, Object, Read};

const STATUSES: &[&str] = &[
    "local", "trialing", "active", "disabled", "deleting", "purged",
];

pub(super) const BILLING_STATUS: Field = OptWord("billingStatus", STATUSES);

pub(super) static BILLING_SUMMARY: Shape = Object(
    "root_billing_summary",
    &[
        ("status", Word("root billing status", STATUSES)),
        ("seatCount", Count),
        ("provider", OptText),
        ("trialEndsAt", OptText),
        ("currentPeriodEndsAt", OptText),
        ("disabledAt", OptText),
        ("purgeAfter", OptText),
        ("purgedAt", OptText),
    ],
);

pub(super) static BILLING_DETAIL: Shape = Both(
    &Object(
        "root_billing_detail",
        &[
            ("currentPeriodStartsAt", OptText),
            ("providerCustomerId", OptText),
            ("providerSubscriptionId", OptText),
            ("providerProductId", OptText),
            ("providerTransactionId", OptText),
            ("entitlementId", OptText),
            ("purgeStartedAt", OptText),
            ("createdAt", Text),
            ("updatedAt", Text),
        ],
    ),
    &BILLING_SUMMARY,
);

pub(super) static STRIPE: Shape = Object(
    "root_org_stripe",
    &[
        ("customerId", OptText),
        ("subscriptionId", OptText),
        ("subscriptionItemId", OptText),
        ("priceId", OptText),
        ("lastInvoiceId", OptText),
        ("desiredPaidCapacity", Count),
        ("desiredRenewalQuantity", Count),
        ("appliedPaidCapacity", Count),
        ("observedQuantity", OptCount),
        ("lastSyncedAt", OptText),
        ("nextAttemptAt", OptText),
        ("attemptCount", Count),
        ("lastError", OptText),
    ],
);

pub(super) static BILLING_EVENT: Shape =
    Read(|value| parse_organization_billing_history_entry(value).map(drop));

pub(super) static SEAT_SYNC: Shape = Object(
    "seatSync",
    &[("rows", List(&SEAT_SYNC_ISSUE)), ("truncated", Flag)],
);

const SEAT_SYNC_CONDITIONS: &[&str] = &["failing", "stalled", "leaseExpired"];

static SEAT_SYNC_ISSUE: Shape = Object(
    "seatSync.row",
    &[
        ("organizationId", Name),
        (
            "conditions",
            Words("seatSync condition", SEAT_SYNC_CONDITIONS),
        ),
        ("attemptCount", Count),
        ("appliedRevision", Count),
        ("desiredRevision", Count),
        ("lastError", OptText),
        ("lastSyncedAt", OptText),
        ("leaseExpiresAt", OptText),
        ("nextAttemptAt", OptText),
    ],
);

pub(super) static TRIAL_EXPIRY: Shape = Object(
    "trialExpiry",
    &[("rows", List(&TRIAL_EXPIRY_ISSUE)), ("truncated", Flag)],
);

static TRIAL_EXPIRY_ISSUE: Shape = Object(
    "trialExpiry.row",
    &[
        ("organizationId", Name),
        ("trialEndsAt", Text),
        ("attemptCount", Count),
        ("lastError", OptText),
        ("nextAttemptAt", OptText),
        ("requiresAttention", Flag),
    ],
);

pub(super) static TRIALS_ENDING: Shape = Object(
    "trialsEnding",
    &[("rows", List(&TRIAL_ENDING)), ("truncated", Flag)],
);

static TRIAL_ENDING: Shape = Object(
    "trialsEnding.row",
    &[("organizationId", Name), ("trialEndsAt", Text)],
);

static REVENUECAT_EVENT: Shape = Object(
    "root_revenuecat_event",
    &[
        ("id", Name),
        ("eventId", Name),
        ("eventType", Name),
        ("outcome", Name),
        ("appUserId", Text),
        ("organizationId", OptName),
        ("sourceOrganizationId", OptName),
        ("store", OptText),
        ("environment", OptText),
        ("productId", OptText),
        ("periodType", OptText),
        ("transactionId", OptText),
        ("originalTransactionId", OptText),
        ("currency", OptText),
        ("priceInPurchasedCurrencyMinor", OptInteger),
        ("purchasedAt", OptText),
        ("expirationAt", OptText),
        ("eventTimestamp", Text),
        ("createdAt", Text),
    ],
);

static ORGANIZATION_REVENUECAT_EVENT: Shape = Both(
    &Object(
        "root_org_rc_event",
        &[("role", Word("RevenueCat event role", &["target", "source"]))],
    ),
    &REVENUECAT_EVENT,
);

pub(super) static ORGANIZATION_REVENUECAT_EVENTS: Shape = Object(
    "root_org_rc_events",
    &[
        ("events", List(&ORGANIZATION_REVENUECAT_EVENT)),
        ("nextCursor", OptText),
    ],
);

pub(super) static REVENUECAT_REPORT: Shape = Object(
    "root_rc_report",
    &[("events", List(&REVENUECAT_EVENT)), ("nextCursor", OptText)],
);
