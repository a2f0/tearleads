//! What each root operation asks the server for, and which answers it refuses.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpMethod;

use super::admin_root_fixtures::{Ask, Asked, ORG, USER, answer, asks};
use super::{TEST_API_ORIGIN, test_admin_client};
#[cfg(feature = "billing")]
use crate::admin::root::RootBillingAdminOp;
use crate::admin::root::{
    RootAdminOp, RootAuditEventsQuery, RootIdentitiesQuery, RootJobRunsQuery,
    RootOrganizationsQuery, RootPendingBlobDeletionsQuery,
};
use crate::sync::SyncError;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::FixedClock;

/// Runs an operation. Returns its result, and the requests without the API's origin.
fn run(ask: &Ask, is_root: bool, body: &Value) -> (Result<Value, SyncError>, Vec<String>) {
    let clock = FixedClock(1_765_000_000_000);
    let mut http = ScriptedHttp::new(vec![json_resp(200, body)]);
    let mut client = test_admin_client(&mut http, &clock, USER, "tok-root");
    let result = ask.run(is_root, &mut client);
    drop(client);
    let requests = http.seen.iter().map(|request| {
        let path = request.url.strip_prefix(TEST_API_ORIGIN).unwrap();
        let path = path.replace(ORG, "ORG").replace(USER, "USER");
        match request.method {
            HttpMethod::Get => path,
            method => format!("{method:?} {path}"),
        }
    });
    (result, requests.collect())
}

/// Sends every operation. Each answer has to come back as the server sent it.
fn requests(asked: Asked) -> Vec<String> {
    let mut requests = Vec::new();
    for (ask, name) in asks(asked) {
        let body = answer(name);
        let (result, sent) = run(&ask, true, &body);
        assert_eq!(result.unwrap(), body, "{name}");
        requests.extend(sent);
    }
    requests
}

/// The error if the operation `name` is answered with `body`.
fn refusal(name: &str, body: &Value) -> Option<String> {
    let (ask, _) = asks(Asked::default())
        .into_iter()
        .find(|(_, answer)| *answer == name)
        .unwrap();
    match run(&ask, true, body).0 {
        Ok(_) => None,
        Err(SyncError::Protocol(message)) => Some(message),
        Err(error) => panic!("{name}: {error:?}"),
    }
}

/// The error if the value at `pointer` of an answer is another one.
fn refusal_if(name: &str, pointer: &str, value: Value) -> Option<String> {
    let mut body = answer(name);
    *body.pointer_mut(pointer).unwrap() = value;
    refusal(name, &body)
}

fn assert_not_sent(ask: &Ask, expected: &str) {
    let (result, sent) = run(ask, true, &json!({}));
    let refused = result.unwrap_err().to_string();
    assert!(refused.contains(expected), "{expected}: {refused}");
    assert!(sent.is_empty(), "{expected}: {sent:?}");
}

#[test]
fn only_root_may_ask() {
    for (ask, name) in asks(Asked::default()) {
        let (result, sent) = run(&ask, false, &answer(name));
        assert!(
            matches!(
                &result,
                Err(SyncError::HttpStatus(http))
                    if http.status == 403 && http.code.as_deref() == Some("root_access_required")
            ),
            "{name}: {result:?}"
        );
        assert!(sent.is_empty(), "{name}: {sent:?}");
    }
}

#[test]
fn requests_name_their_page_and_filters() {
    let page = "cursor=c%2F1%20%2B%C3%A9&limit=7";
    let mut expected = vec![
        "/root/identities?cursor=c%2F1%20%2B%C3%A9&fingerprint=abcdef0123&limit=7&rootOnly=false&userId=USER".to_owned(),
        "/root/identities/USER".to_owned(),
        "/root/identities/USER/organizations".to_owned(),
        format!("/root/organizations?{page}&search=a%26b%3Dc"),
        "/root/organizations/ORG".to_owned(),
        format!("/root/organizations/ORG/identities?{page}"),
        "/root/organizations/ORG/data-usage".to_owned(),
        format!("/root/reports/data-usage?{page}&search=a%26b%3Dc"),
        format!("/root/blobs/pending-deletion?{page}&organizationId=ORG"),
        "/root/reports/ops-health".to_owned(),
        "/root/jobs".to_owned(),
        format!("/root/jobs/billing-sweep/runs?{page}&status=failed"),
        "/root/jobs/billing-sweep/runs/run-1".to_owned(),
        format!("/root/audit-events?{page}&subjectId=USER"),
        "Put /root/identities/USER/suspension".to_owned(),
        "Delete /root/identities/USER/suspension".to_owned(),
    ];
    if cfg!(feature = "billing") {
        expected.extend([
            format!("/root/organizations/ORG/revenuecat-events?{page}"),
            format!("/root/reports/revenuecat-events?{page}&disposition=unmatched"),
        ]);
    }
    let asked = Asked {
        cursor: Some("c/1 +é"),
        limit: Some(7),
        search: Some("a&b=c"),
        filtered: true,
    };
    assert_eq!(requests(asked), expected);
}

#[test]
fn requests_leave_out_what_is_absent_or_empty() {
    let plain = requests(Asked::default());
    assert!(plain.iter().all(|path| !path.contains('?')), "{plain:?}");
    let empty = Asked {
        cursor: Some(""),
        search: Some(""),
        ..Asked::default()
    };
    for ((ask, name), path) in asks(empty).iter().zip(plain) {
        let body = answer(name);
        let (result, sent) = run(ask, true, &body);
        if *name == "pending blob deletions" {
            let refused = result.unwrap_err().to_string();
            assert!(
                refused.contains("cursor must be 1..=512 bytes"),
                "{refused}"
            );
            assert!(sent.is_empty(), "{sent:?}");
        } else {
            assert_eq!(result.unwrap(), body, "{name}");
            assert_eq!(sent, [path]);
        }
    }
}

#[test]
fn malformed_parameters_are_refused_before_the_request() {
    let text = |text: &str| Some(text.to_owned());
    let fingerprint = |fingerprint: &str| {
        RootAdminOp::ListIdentities(RootIdentitiesQuery {
            fingerprint: text(fingerprint),
            ..Default::default()
        })
    };
    let long_search = RootOrganizationsQuery {
        search: Some("é".repeat(201)),
        ..Default::default()
    };
    let bad_id = || "not-a-uuid".to_owned();
    let hex = "root identities fingerprint must be 8..=64 lowercase hex chars";
    for (op, expected) in [
        (fingerprint("abc"), hex),
        (fingerprint("ABCDEF01"), hex),
        (fingerprint(&"a".repeat(65)), hex),
        (
            RootAdminOp::ListIdentities(RootIdentitiesQuery {
                user_id: text("not-a-uuid"),
                ..Default::default()
            }),
            "root userId must be a UUIDv4",
        ),
        (
            RootAdminOp::GetIdentity { user_id: bad_id() },
            "root userId must be a UUIDv4",
        ),
        (
            RootAdminOp::SuspendIdentity { user_id: bad_id() },
            "root userId must be a UUIDv4",
        ),
        (
            RootAdminOp::GetOrganization {
                organization_id: bad_id(),
            },
            "root organizationId must be a UUIDv4",
        ),
        (
            RootAdminOp::ListDataUsageReport(long_search),
            "root organizations search exceeds 200 chars",
        ),
        (
            RootAdminOp::ListPendingBlobDeletions(RootPendingBlobDeletionsQuery {
                organization_id: text("not-a-uuid"),
                ..Default::default()
            }),
            "root organizationId must be a UUIDv4",
        ),
        (
            RootAdminOp::ListAuditEvents(RootAuditEventsQuery {
                subject_id: text("not-a-uuid"),
                ..Default::default()
            }),
            "root subjectId must be a UUIDv4",
        ),
        (
            RootAdminOp::ListJobRuns {
                job_id: "Bad_Job".to_owned(),
                query: RootJobRunsQuery::default(),
            },
            "invalid root jobId: Bad_Job",
        ),
        (
            RootAdminOp::GetJobRun {
                job_id: "billing-sweep".to_owned(),
                run_id: "a/b".to_owned(),
            },
            "runId",
        ),
    ] {
        assert_not_sent(&Ask::Root(op), expected);
    }
}

#[test]
fn page_sizes_out_of_range_are_refused_before_the_request() {
    for limit in [0, 201] {
        let asked = Asked {
            limit: Some(limit),
            ..Asked::default()
        };
        let mut lists = 0;
        for (ask, name) in asks(asked) {
            let list = match name {
                "data usage report" => "organizations",
                "identities"
                | "organizations"
                | "organization identities"
                | "job runs"
                | "audit events"
                | "pending blob deletions"
                | "organization revenuecat events"
                | "revenuecat report" => name,
                _ => continue,
            };
            lists += 1;
            let most = if list == "pending blob deletions" {
                100
            } else {
                200
            };
            assert_not_sent(&ask, &format!("{list} limit {limit} must be in 1..={most}"));
        }
        assert_eq!(lists, if cfg!(feature = "billing") { 9 } else { 7 });
    }
}

#[cfg(feature = "billing")]
#[test]
fn a_malformed_organization_is_refused_before_its_billing_request() {
    let op = RootBillingAdminOp::ListOrganizationRevenuecatEvents {
        organization_id: "not-a-uuid".to_owned(),
        cursor: None,
        limit: None,
    };
    assert_not_sent(&Ask::Billing(op), "root organizationId must be a UUIDv4");
}

/// The pointers of all values in `value`, apart from those that only hosted servers send.
fn pointers(value: &Value, at: &str, found: &mut Vec<String>) {
    const HOSTED: [&str; 8] = [
        "billing",
        "billingStatus",
        "stripe",
        "history",
        "seatSync",
        "trialExpiry",
        "trialsEnding",
        "role",
    ];
    found.push(at.to_owned());
    match value {
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                pointers(item, &format!("{at}/{index}"), found);
            }
        }
        Value::Object(fields) => {
            for (key, field) in fields {
                if cfg!(feature = "billing") || !HOSTED.contains(&key.as_str()) {
                    pointers(field, &format!("{at}/{key}"), found);
                }
            }
        }
        _ => {}
    }
}

#[test]
fn every_field_of_an_answer_is_checked() {
    for (_, name) in asks(Asked::default()) {
        let body = answer(name);
        let mut found = Vec::new();
        pointers(&body, "", &mut found);
        for pointer in found {
            // No field holds both: a list is refused for a list's item, and so is a flag.
            let other = match body.pointer(&pointer).unwrap() {
                Value::Bool(_) => json!("true"),
                Value::Array(_) => json!({}),
                _ => json!([]),
            };
            let refused = refusal_if(name, &pointer, other);
            assert!(refused.is_some(), "{name}: {pointer} is not checked");
        }
    }
}

#[test]
fn absent_fields_are_refused_unless_they_are_optional() {
    for (name, parent, field, expected) in [
        ("identities", "", "nextCursor", None),
        (
            "identities",
            "",
            "identities",
            Some("field 'identities' is required"),
        ),
        ("identities", "/identities/0", "suspendedAt", None),
        (
            "identities",
            "/identities/0",
            "userId",
            Some("field 'userId' is required"),
        ),
        ("suspension", "", "identity", Some("missing identity")),
        ("jobs", "/jobs/0", "lastRun", None),
        (
            "jobs",
            "/jobs/0",
            "schedule",
            Some("root_job missing schedule"),
        ),
        ("job run", "/steps/0", "error", None),
        ("job run", "/steps/0", "counts", Some("missing counts")),
        ("job run", "", "output", Some("missing output")),
    ] {
        for null in [false, true] {
            let mut body = answer(name);
            let object = body.pointer_mut(parent).unwrap().as_object_mut().unwrap();
            let _ = object.remove(field).unwrap();
            if null {
                let _ = object.insert(field.to_owned(), Value::Null);
            }
            match (refusal(name, &body), expected) {
                (None, None) => {}
                (Some(_), Some(_)) if null => {}
                (Some(refused), Some(expected)) => {
                    assert!(refused.contains(expected), "{refused}");
                }
                (refused, _) => panic!("{name}{parent}/{field} {null}: {refused:?}"),
            }
        }
    }
}

#[test]
fn answers_with_unknown_words_or_malformed_values_are_refused() {
    let identity = "/identities/0/signingKeyFingerprint";
    let run = "/runs/0";
    for (name, pointer, value, expected) in [
        (
            "organization identities",
            "/identities/0/roster/status",
            "gone",
            "invalid root roster status 'gone'",
        ),
        (
            "jobs",
            "/jobs/0/schedule/timezone",
            "gone",
            "invalid job schedule timezone 'gone'",
        ),
        (
            "jobs",
            "/jobs/0/health",
            "gone",
            "invalid job health 'gone'",
        ),
        (
            "job runs",
            &format!("{run}/status"),
            "gone",
            "invalid job run status 'gone'",
        ),
        (
            "job run",
            "/steps/0/status",
            "gone",
            "invalid job step status 'gone'",
        ),
        (
            "job run",
            "/output/lines/0/level",
            "gone",
            "invalid job output level 'gone'",
        ),
        (
            "ops health",
            "/purges/rows/0/status",
            "gone",
            "invalid purge issue status 'gone'",
        ),
        (
            "identities",
            identity,
            "ab",
            "root_identity.signingKeyFingerprint must be 64-hex",
        ),
        (
            "identity",
            "/sessions/0/id",
            "ab",
            "root_identity_session.id must be 64-hex",
        ),
        (
            "audit events",
            "/events/0/actorSigningKeyFingerprint",
            "ab",
            "root_audit_event.actorSigningKeyFingerprint must be 64-hex",
        ),
        (
            "identity",
            "/sessions/0/ipAddresses/0",
            "",
            "ipAddresses must contain non-empty strings",
        ),
        (
            "job runs",
            &format!("{run}/failedSteps/0"),
            "",
            "failedSteps must contain non-empty strings",
        ),
        (
            "identities",
            "/identities/0/userId",
            "",
            "field 'userId' must be non-empty",
        ),
        (
            "audit events",
            "/events/0/targetUserId",
            "",
            "must be non-empty when present",
        ),
    ] {
        let refused = refusal_if(name, pointer, json!(value)).unwrap();
        assert!(refused.contains(expected), "{pointer}: {refused}");
    }
    for count in [json!(-1), json!(1.5), json!(9_007_199_254_740_992_u64)] {
        let pointer = "/runs/0/durationMs";
        assert!(refusal_if("job runs", pointer, count).is_some());
    }
    let counts = refusal_if("job run", "/steps/0/counts/checked", Value::Null).unwrap();
    assert_eq!(counts, "counts.checked must be a finite number");
}

/// The words are those of `packages/validators/src/response/root`, and for a billing status
/// those of `packages/validators/src/response/billing/organizationBilling.ts`.
#[test]
fn every_word_of_the_api_is_accepted() {
    for (name, pointer, words) in [
        (
            "organization identities",
            "/identities/0/roster/status",
            "active disabled",
        ),
        (
            "jobs",
            "/jobs/0/health",
            "healthy running failing late neverRun",
        ),
        (
            "job runs",
            "/runs/0/status",
            "running succeeded failed abandoned",
        ),
        ("job run", "/steps/0/status", "succeeded failed"),
        (
            "job run",
            "/output/lines/0/level",
            "debug error info log warn",
        ),
        ("ops health", "/purges/rows/0/status", "disabled deleting"),
        #[cfg(feature = "billing")]
        (
            "organizations",
            "/organizations/0/billingStatus",
            "local trialing active disabled deleting purged",
        ),
        #[cfg(feature = "billing")]
        (
            "ops health",
            "/seatSync/rows/0/conditions/0",
            "failing stalled leaseExpired",
        ),
        #[cfg(feature = "billing")]
        (
            "organization revenuecat events",
            "/events/0/role",
            "target source",
        ),
    ] {
        for word in words.split(' ') {
            assert_eq!(refusal_if(name, pointer, json!(word)), None, "{word}");
        }
    }
}

#[cfg(feature = "billing")]
#[test]
fn billing_answers_with_unknown_words_are_refused() {
    for (name, pointer, expected) in [
        (
            "organizations",
            "/organizations/0/billingStatus",
            "invalid billingStatus 'gone'",
        ),
        (
            "identity organizations",
            "/organizations/0/billing/status",
            "invalid root billing status 'gone'",
        ),
        (
            "ops health",
            "/seatSync/rows/0/conditions/1",
            "invalid seatSync condition",
        ),
        (
            "organization revenuecat events",
            "/events/0/role",
            "invalid RevenueCat event role 'gone'",
        ),
    ] {
        let refused = refusal_if(name, pointer, json!("gone")).unwrap();
        assert!(refused.contains(expected), "{pointer}: {refused}");
    }
    for optional in ["/billing", "/stripe"] {
        assert_eq!(refusal_if("organization", optional, Value::Null), None);
    }
}
