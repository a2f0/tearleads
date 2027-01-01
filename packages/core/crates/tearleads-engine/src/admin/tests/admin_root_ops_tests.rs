#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use super::admin_root_tests::{
    ROOT_TEST_NOW_ISO, ROOT_TEST_ORG_ID, ROOT_TEST_USER_ID, root_test_fp,
};
use super::test_admin_client;
use crate::admin::root::{
    RootAdminContext, RootAuditEventsQuery, RootJobRunFilter, RootJobRunsQuery, root_get_job_run,
    root_get_ops_health_report, root_list_audit_events, root_list_job_runs, root_list_jobs,
};
#[cfg(feature = "billing")]
use crate::admin::root::{
    RootRevenuecatDisposition, root_list_organization_revenuecat_events,
    root_list_revenuecat_events_report,
};
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::FixedClock;

#[cfg(feature = "billing")]
fn rc_event_json() -> Value {
    json!({
        "id": "rc-row-1",
        "eventId": "evt_1",
        "eventType": "INITIAL_PURCHASE",
        "outcome": "applied",
        "appUserId": ROOT_TEST_USER_ID,
        "organizationId": ROOT_TEST_ORG_ID,
        "sourceOrganizationId": Value::Null,
        "store": "APP_STORE",
        "environment": "PRODUCTION",
        "productId": "sync_solo_monthly",
        "periodType": "NORMAL",
        "transactionId": "tx_1",
        "originalTransactionId": "otx_1",
        "currency": "USD",
        "priceInPurchasedCurrencyMinor": 500,
        "purchasedAt": ROOT_TEST_NOW_ISO,
        "expirationAt": "2026-05-01T12:00:00.000Z",
        "eventTimestamp": ROOT_TEST_NOW_ISO,
        "createdAt": ROOT_TEST_NOW_ISO,
    })
}

pub(crate) fn scripted_root_ops_responses() -> Vec<tearleads_client::ports::HttpResponse> {
    let run_summary = json!({
        "id": "run-1",
        "jobId": "billing-sweep",
        "status": "succeeded",
        "scheduledAt": ROOT_TEST_NOW_ISO,
        "startedAt": ROOT_TEST_NOW_ISO,
        "finishedAt": ROOT_TEST_NOW_ISO,
        "durationMs": 42,
        "failedSteps": [],
        "error": Value::Null,
    });
    let mut run_detail = run_summary.clone();
    run_detail["steps"] = json!([{
        "name": "expire-trials",
        "label": "Expire Trials",
        "status": "succeeded",
        "startedAt": ROOT_TEST_NOW_ISO,
        "durationMs": 12,
        "counts": { "checked": 5 },
        "failedItems": 0,
        "error": Value::Null,
    }]);
    run_detail["output"] = json!({
        "lines": [{ "at": ROOT_TEST_NOW_ISO, "level": "info", "step": "expire-trials", "text": "done" }],
        "omittedLines": 0,
    });
    let mut responses = vec![
        json_resp(
            200,
            &json!({
                "generatedAt": ROOT_TEST_NOW_ISO,
                "seatSync": { "rows": [], "truncated": false },
                "trialExpiry": { "rows": [], "truncated": false },
                "purges": { "rows": [], "truncated": false },
                "trialsEnding": { "rows": [], "truncated": false },
                "purgesDue": { "rows": [], "truncated": false },
                "documentUpdateCounts": { "triggerPresent": true, "rows": [], "truncated": false },
            }),
        ),
        json_resp(
            200,
            &json!({
                "generatedAt": ROOT_TEST_NOW_ISO,
                "jobs": [{
                    "id": "billing-sweep",
                    "name": "Billing Sweep",
                    "description": "Runs maintenance",
                    "schedule": {
                        "cron": "* * * * *",
                        "description": "Every minute",
                        "timezone": "UTC",
                        "nextRunAt": ROOT_TEST_NOW_ISO,
                        "previousRunAt": ROOT_TEST_NOW_ISO,
                    },
                    "steps": [{ "name": "expire-trials", "label": "Expire Trials", "description": "d" }],
                    "health": "healthy",
                    "lastRun": run_summary,
                    "lastSucceededAt": ROOT_TEST_NOW_ISO,
                    "lastFailedAt": Value::Null,
                }],
            }),
        ),
        json_resp(
            200,
            &json!({ "runs": [run_summary], "nextCursor": Value::Null }),
        ),
        json_resp(200, &run_detail),
    ];
    #[cfg(feature = "billing")]
    {
        let mut rc_org_ev = rc_event_json();
        rc_org_ev["role"] = json!("target");
        responses.push(json_resp(
            200,
            &json!({ "events": [rc_org_ev], "nextCursor": Value::Null }),
        ));
        responses.push(json_resp(
            200,
            &json!({ "events": [rc_event_json()], "nextCursor": Value::Null }),
        ));
    }
    responses.push(json_resp(
        200,
        &json!({
            "events": [{
                "id": "aud-1",
                "action": "root.identities.list",
                "actorUserId": ROOT_TEST_USER_ID,
                "actorSigningKeyFingerprint": root_test_fp(),
                "filter": "limit=10",
                "occurredAt": ROOT_TEST_NOW_ISO,
                "sourceIpAddress": "198.51.100.1",
                "targetOrganizationId": Value::Null,
                "targetUserId": Value::Null,
            }],
            "nextCursor": Value::Null,
            "operatorOrganizationId": ROOT_TEST_ORG_ID,
        }),
    ));
    responses
}

#[test]
fn root_ops_health_jobs_revenuecat_and_audit_endpoints() {
    let clock = FixedClock(1_765_000_000_000);
    let mut http = ScriptedHttp::new(scripted_root_ops_responses());
    let mut client = test_admin_client(&mut http, &clock, ROOT_TEST_USER_ID, "tok-root");
    let root = RootAdminContext::new(true);

    assert!(
        root_get_ops_health_report(root, &mut client)
            .unwrap()
            .document_update_counts
            .trigger_present
    );
    assert_eq!(root_list_jobs(root, &mut client).unwrap().jobs.len(), 1);
    assert_eq!(
        root_list_job_runs(
            root,
            &mut client,
            "billing-sweep",
            &RootJobRunsQuery {
                status: Some(RootJobRunFilter::Succeeded),
                limit: Some(10),
                ..Default::default()
            }
        )
        .unwrap()
        .runs
        .len(),
        1
    );
    assert_eq!(
        root_get_job_run(root, &mut client, "billing-sweep", "run-1")
            .unwrap()
            .steps
            .len(),
        1
    );
    #[cfg(feature = "billing")]
    {
        assert_eq!(
            root_list_organization_revenuecat_events(
                root,
                &mut client,
                ROOT_TEST_ORG_ID,
                None,
                Some(25)
            )
            .unwrap()
            .events[0]
                .role,
            "target"
        );
        assert_eq!(
            root_list_revenuecat_events_report(
                root,
                &mut client,
                None,
                Some(25),
                Some(RootRevenuecatDisposition::Both),
            )
            .unwrap()
            .events
            .len(),
            1
        );
    }
    assert_eq!(
        root_list_audit_events(
            root,
            &mut client,
            &RootAuditEventsQuery {
                subject_id: Some(ROOT_TEST_USER_ID.to_owned()),
                limit: Some(10),
                ..Default::default()
            }
        )
        .unwrap()
        .events
        .len(),
        1
    );
    drop(client);
    #[cfg(feature = "billing")]
    {
        assert_eq!(http.seen.len(), 7);
        assert!(http.seen[5].url.contains("disposition=both"));
        assert!(http.seen[6].url.contains("subjectId="));
    }
    #[cfg(not(feature = "billing"))]
    {
        assert_eq!(http.seen.len(), 5);
        assert!(http.seen[4].url.contains("subjectId="));
    }
}
