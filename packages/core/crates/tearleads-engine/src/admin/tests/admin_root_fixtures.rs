//! Every operation of the root console, with an answer to it that has all fields.

use serde_json::{Value, json};
use tearleads_client::ports::HttpPort;

use super::admin_org_read_model_tests::org_usage_json;
use crate::admin::http::AdminHttpClient;
use crate::admin::root::{
    RootAdminContext, RootAdminOp, RootAuditEventsQuery, RootIdentitiesQuery, RootJobRunFilter,
    RootJobRunsQuery, RootOrganizationsQuery, RootPendingBlobDeletionsQuery, root_admin,
};
#[cfg(feature = "billing")]
use crate::admin::root::{RootBillingAdminOp, RootRevenuecatDisposition, root_billing_admin};
use crate::sync::SyncError;
use crate::test_support::FixedClock;

pub(super) const ORG: &str = "11111111-1111-4111-8111-111111111111";
pub(super) const USER: &str = "22222222-2222-4222-8222-222222222222";
const NOW: &str = "2026-04-01T12:00:00.000Z";

/// An operation on either service of the root console.
pub(super) enum Ask {
    Root(RootAdminOp),
    #[cfg(feature = "billing")]
    Billing(RootBillingAdminOp),
}

impl Ask {
    pub(super) fn run<H: HttpPort>(
        &self,
        is_root: bool,
        client: &mut AdminHttpClient<'_, H, FixedClock>,
    ) -> Result<Value, SyncError> {
        let ctx = RootAdminContext::new(is_root);
        match self {
            Self::Root(op) => root_admin(ctx, client, op),
            #[cfg(feature = "billing")]
            Self::Billing(op) => root_billing_admin(ctx, client, op),
        }
    }
}

/// The optional parts of a request.
#[derive(Clone, Copy, Default)]
pub(super) struct Asked {
    pub(super) cursor: Option<&'static str>,
    pub(super) limit: Option<u32>,
    pub(super) search: Option<&'static str>,
    pub(super) filtered: bool,
}

impl Asked {
    /// The value, if the request has filters.
    fn filter(self, value: &str) -> Option<String> {
        self.filtered.then(|| value.to_owned())
    }

    fn organizations(self) -> RootOrganizationsQuery {
        RootOrganizationsQuery {
            cursor: self.cursor.map(str::to_owned),
            limit: self.limit,
            search: self.search.map(str::to_owned),
        }
    }
}

fn directory_asks(asked: Asked) -> Vec<(RootAdminOp, &'static str)> {
    let (user_id, organization_id) = (USER.to_owned(), ORG.to_owned());
    let cursor = asked.cursor.map(str::to_owned);
    let limit = asked.limit;
    vec![
        (
            RootAdminOp::ListIdentities(RootIdentitiesQuery {
                cursor: cursor.clone(),
                fingerprint: asked.filter("abcdef0123"),
                limit,
                root_only: asked.filtered.then_some(false),
                user_id: asked.filter(USER),
            }),
            "identities",
        ),
        (
            RootAdminOp::GetIdentity {
                user_id: user_id.clone(),
            },
            "identity",
        ),
        (
            RootAdminOp::ListIdentityOrganizations { user_id },
            "identity organizations",
        ),
        (
            RootAdminOp::ListOrganizations(asked.organizations()),
            "organizations",
        ),
        (
            RootAdminOp::GetOrganization {
                organization_id: organization_id.clone(),
            },
            "organization",
        ),
        (
            RootAdminOp::ListOrganizationIdentities {
                organization_id: organization_id.clone(),
                cursor: cursor.clone(),
                limit,
            },
            "organization identities",
        ),
        (
            RootAdminOp::GetOrganizationDataUsage { organization_id },
            "data usage",
        ),
        (
            RootAdminOp::ListDataUsageReport(asked.organizations()),
            "data usage report",
        ),
        (
            RootAdminOp::ListPendingBlobDeletions(RootPendingBlobDeletionsQuery {
                cursor,
                limit,
                organization_id: asked.filter(ORG),
            }),
            "pending blob deletions",
        ),
    ]
}

fn operations_asks(asked: Asked) -> Vec<(RootAdminOp, &'static str)> {
    let (job_id, run_id) = ("billing-sweep".to_owned(), "run-1".to_owned());
    let (cursor, user_id) = (asked.cursor.map(str::to_owned), USER.to_owned());
    let limit = asked.limit;
    vec![
        (RootAdminOp::GetOpsHealthReport, "ops health"),
        (RootAdminOp::ListJobs, "jobs"),
        (
            RootAdminOp::ListJobRuns {
                job_id: job_id.clone(),
                query: RootJobRunsQuery {
                    cursor: cursor.clone(),
                    limit,
                    status: asked.filtered.then_some(RootJobRunFilter::Failed),
                },
            },
            "job runs",
        ),
        (RootAdminOp::GetJobRun { job_id, run_id }, "job run"),
        (
            RootAdminOp::ListAuditEvents(RootAuditEventsQuery {
                cursor,
                limit,
                subject_id: asked.filter(USER),
            }),
            "audit events",
        ),
        (
            RootAdminOp::SuspendIdentity {
                user_id: user_id.clone(),
            },
            "suspension",
        ),
        (
            RootAdminOp::LiftIdentitySuspension { user_id },
            "suspension",
        ),
    ]
}

/// The operations, each with the name of its answer in [`answer`].
pub(super) fn asks(asked: Asked) -> Vec<(Ask, &'static str)> {
    let root = directory_asks(asked)
        .into_iter()
        .chain(operations_asks(asked));
    let asks = root.map(|(op, answer)| (Ask::Root(op), answer));
    #[cfg(feature = "billing")]
    let asks = asks.chain(billing_asks(asked));
    asks.collect()
}

#[cfg(feature = "billing")]
fn billing_asks(asked: Asked) -> [(Ask, &'static str); 2] {
    let cursor = asked.cursor.map(str::to_owned);
    let limit = asked.limit;
    [
        (
            Ask::Billing(RootBillingAdminOp::ListOrganizationRevenuecatEvents {
                organization_id: ORG.to_owned(),
                cursor: cursor.clone(),
                limit,
            }),
            "organization revenuecat events",
        ),
        (
            Ask::Billing(RootBillingAdminOp::ListRevenuecatEventsReport {
                cursor,
                limit,
                disposition: asked
                    .filtered
                    .then_some(RootRevenuecatDisposition::Unmatched),
            }),
            "revenuecat report",
        ),
    ]
}

/// A server's answer. Hosted servers also send the billing fields.
pub(super) fn answer(name: &str) -> Value {
    let page = |rows: &str, row: Value| json!({ rows: [row], "nextCursor": "page-2" });
    match name {
        "identities" => page("identities", identity()),
        "identity" => json!({
            "identity": identity(),
            "deviceChain": {
                "activeDeviceCount": 2,
                "removedDeviceCount": 1,
                "byteLength": 4096,
                "headStoredAt": NOW,
                "keyEpoch": 2,
                "length": 3,
            },
            "sessions": [{
                "id": "b".repeat(64),
                "createdAt": NOW,
                "lastActiveAt": NOW,
                "ipAddresses": ["198.51.100.1"],
                "lastActiveIp": "198.51.100.1",
                "signingKeyFingerprint": "a".repeat(64),
            }],
        }),
        "identity organizations" => json!({ "organizations": [{
            "organizationId": ORG,
            "createdAt": NOW,
            "isDefaultOrganization": true,
            "roster": roster(),
            "billing": billing_summary(),
        }] }),
        "organizations" => page("organizations", organization()),
        "organization" => organization_detail(),
        "organization identities" => page(
            "identities",
            json!({ "identity": identity(), "roster": roster() }),
        ),
        "data usage" => data_usage(),
        "data usage report" => page(
            "organizations",
            json!({ "organization": organization(), "dataUsage": data_usage() }),
        ),
        "pending blob deletions" => json!({
            "blobs": [{
                "blobId": "blob-1",
                "organizationId": ORG,
                "byteLength": 128,
                "status": "grace-period",
                "dereferencedAt": NOW,
                "eligibleAfter": NOW,
                "reclaimAttemptedAt": NOW,
                "prunedAt": NOW,
                "objectDeleteAttemptedAt": NOW,
            }],
            "nextAfterId": "blob-1",
        }),
        "suspension" => json!({ "identity": identity() }),
        "ops health" => ops_health(),
        "jobs" => jobs(),
        "job runs" => page("runs", job_run()),
        "job run" => job_run_detail(),
        "organization revenuecat events" => {
            let mut event = revenuecat_event();
            event["role"] = json!("target");
            page("events", event)
        }
        "revenuecat report" => page("events", revenuecat_event()),
        "audit events" => audit_events(),
        name => panic!("no answer called {name}"),
    }
}

fn identity() -> Value {
    json!({
        "userId": USER,
        "defaultOrganizationId": ORG,
        "signingKeyFingerprint": "a".repeat(64),
        "isRoot": false,
        "createdAt": NOW,
        "lastActiveAt": NOW,
        "registrationSourceIpAddress": "198.51.100.1",
        "suspendedAt": NOW,
        "deletedAt": NOW,
    })
}

fn roster() -> Value {
    json!({
        "status": "active",
        "holdsSeat": true,
        "joinedAt": NOW,
        "disabledAt": NOW,
        "syncPausedAt": NOW,
    })
}

fn organization() -> Value {
    json!({ "organizationId": ORG, "createdAt": NOW, "billingStatus": "active" })
}

fn data_usage() -> Value {
    let categories = [(10, 1, 1), (20, 1, 1), (30, 1, 1), (40, 1, 1)];
    org_usage_json(ORG, (1, 100), categories)
}

fn billing_summary() -> Value {
    json!({
        "status": "active",
        "seatCount": 5,
        "provider": "revenuecat",
        "trialEndsAt": NOW,
        "currentPeriodEndsAt": NOW,
        "disabledAt": NOW,
        "purgeAfter": NOW,
        "purgedAt": NOW,
    })
}

fn organization_detail() -> Value {
    let mut billing = billing_summary();
    for (field, value) in [
        ("currentPeriodStartsAt", NOW),
        ("providerCustomerId", "customer"),
        ("providerSubscriptionId", "subscription"),
        ("providerProductId", "product"),
        ("providerTransactionId", "transaction"),
        ("entitlementId", "entitlement"),
        ("purgeStartedAt", NOW),
        ("createdAt", NOW),
        ("updatedAt", NOW),
    ] {
        billing[field] = json!(value);
    }
    json!({
        "organization": organization(),
        "overview": {
            "adminGroupId": "g-adm",
            "memberGroupId": "g-mem",
            "activeMemberCount": 2,
            "disabledMemberCount": 0,
            "syncPausedMemberCount": 0,
            "openSeatAssignmentCount": 2,
        },
        "billing": billing,
        "stripe": {
            "customerId": "cus_1",
            "subscriptionId": "sub_1",
            "subscriptionItemId": "si_1",
            "priceId": "price_1",
            "lastInvoiceId": "in_1",
            "desiredPaidCapacity": 5,
            "desiredRenewalQuantity": 5,
            "appliedPaidCapacity": 5,
            "observedQuantity": 5,
            "lastSyncedAt": NOW,
            "nextAttemptAt": NOW,
            "attemptCount": 1,
            "lastError": "card declined",
        },
        "history": [{
            "id": "h-1",
            "category": "invoice",
            "provider": "stripe",
            "environment": "production",
            "eventType": "invoice.paid",
            "outcome": "applied",
            "occurredAt": NOW,
            "productId": "product",
            "transactionId": "transaction",
            "invoiceId": "in_1",
            "subscriptionId": "sub_1",
            "billingReason": "subscription_cycle",
            "seatCount": 5,
            "seatDelta": -1,
            "activeSeatCount": 4,
            "priceId": "price_1",
            "unitAmount": 500,
            "currency": "usd",
            "interval": "month",
            "intervalCount": 1,
            "totalAmount": 2500,
            "totalCurrency": "usd",
            "periodStartsAt": NOW,
            "periodEndsAt": NOW,
        }],
    })
}

fn revenuecat_event() -> Value {
    json!({
        "id": "rc-row-1",
        "eventId": "evt_1",
        "eventType": "INITIAL_PURCHASE",
        "outcome": "applied",
        "appUserId": USER,
        "organizationId": ORG,
        "sourceOrganizationId": ORG,
        "store": "APP_STORE",
        "environment": "PRODUCTION",
        "productId": "sync_solo_monthly",
        "periodType": "NORMAL",
        "transactionId": "tx_1",
        "originalTransactionId": "otx_1",
        "currency": "USD",
        "priceInPurchasedCurrencyMinor": -500,
        "purchasedAt": NOW,
        "expirationAt": NOW,
        "eventTimestamp": NOW,
        "createdAt": NOW,
    })
}

fn audit_events() -> Value {
    json!({
        "events": [{
            "id": "aud-1",
            "action": "root.identities.list",
            "actorUserId": USER,
            "actorSigningKeyFingerprint": "a".repeat(64),
            "filter": "limit=10",
            "occurredAt": NOW,
            "sourceIpAddress": "198.51.100.1",
            "targetOrganizationId": ORG,
            "targetUserId": USER,
        }],
        "nextCursor": "page-2",
        "operatorOrganizationId": ORG,
    })
}

fn ops_health() -> Value {
    let rows = |row: Value| json!({ "rows": [row], "truncated": false });
    json!({
        "generatedAt": NOW,
        "seatSync": rows(json!({
            "organizationId": ORG,
            "conditions": ["failing", "stalled", "leaseExpired"],
            "attemptCount": 3,
            "appliedRevision": 1,
            "desiredRevision": 2,
            "lastError": "timeout",
            "lastSyncedAt": NOW,
            "leaseExpiresAt": NOW,
            "nextAttemptAt": NOW,
        })),
        "trialExpiry": rows(json!({
            "organizationId": ORG,
            "trialEndsAt": NOW,
            "attemptCount": 2,
            "lastError": "timeout",
            "nextAttemptAt": NOW,
            "requiresAttention": true,
        })),
        "purges": rows(json!({
            "organizationId": ORG,
            "status": "disabled",
            "purgeAfter": NOW,
            "purgeStartedAt": NOW,
        })),
        "trialsEnding": rows(json!({ "organizationId": ORG, "trialEndsAt": NOW })),
        "purgesDue": rows(json!({
            "organizationId": ORG,
            "disabledAt": NOW,
            "purgeAfter": NOW,
        })),
        "documentUpdateCounts": {
            "triggerPresent": true,
            "rows": [{ "documentId": "doc-1", "storedCount": -1, "actualCount": 4 }],
            "truncated": false,
        },
    })
}

fn jobs() -> Value {
    json!({
        "generatedAt": NOW,
        "jobs": [{
            "id": "billing-sweep",
            "name": "Billing Sweep",
            "description": "Runs maintenance",
            "schedule": {
                "cron": "* * * * *",
                "description": "Every minute",
                "timezone": "UTC",
                "nextRunAt": NOW,
                "previousRunAt": NOW,
            },
            "steps": [{
                "name": "expire-trials",
                "label": "Expire Trials",
                "description": "Ends trials",
            }],
            "health": "healthy",
            "lastRun": job_run(),
            "lastSucceededAt": NOW,
            "lastFailedAt": NOW,
        }],
    })
}

fn job_run() -> Value {
    json!({
        "id": "run-1",
        "jobId": "billing-sweep",
        "status": "succeeded",
        "scheduledAt": NOW,
        "startedAt": NOW,
        "finishedAt": NOW,
        "durationMs": 42,
        "failedSteps": ["expire-trials"],
        "error": "one step failed",
    })
}

fn job_run_detail() -> Value {
    let mut run = job_run();
    run["steps"] = json!([{
        "name": "expire-trials",
        "label": "Expire Trials",
        "status": "succeeded",
        "startedAt": NOW,
        "durationMs": 12,
        "counts": { "checked": 5, "ratio": 0.5 },
        "failedItems": 1,
        "error": { "name": "Error", "message": "timeout" },
    }]);
    run["output"] = json!({
        "lines": [{ "at": NOW, "level": "info", "step": "expire-trials", "text": "done" }],
        "omittedLines": 0,
    });
    run
}
