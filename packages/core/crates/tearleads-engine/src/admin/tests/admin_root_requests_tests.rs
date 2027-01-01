//! What each root list asks the server for, and which answers it refuses.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;

use super::admin_root_ops_tests::scripted_root_ops_responses;
use super::admin_root_tests::{
    ROOT_TEST_ORG_ID as ORG, ROOT_TEST_USER_ID as USER, scripted_root_core_responses,
};
use super::{TEST_API_ORIGIN, test_admin_client};
use crate::admin::http::AdminHttpClient;
use crate::admin::root::{
    RootAdminContext, RootAuditEventsQuery, RootIdentitiesQuery, RootJobRunFilter,
    RootJobRunsQuery, RootOrganizationsQuery, RootPendingBlobDeletionsQuery, root_get_identity,
    root_get_job_run, root_get_ops_health_report, root_get_organization,
    root_get_organization_data_usage, root_lift_identity_suspension, root_list_audit_events,
    root_list_data_usage_report, root_list_identities, root_list_identity_organizations,
    root_list_job_runs, root_list_jobs, root_list_organization_identities, root_list_organizations,
    root_list_pending_blob_deletions, root_suspend_identity,
};
#[cfg(feature = "billing")]
use crate::admin::root::{
    RootRevenuecatDisposition, root_list_organization_revenuecat_events,
    root_list_revenuecat_events_report,
};
use crate::sync::SyncError;
use crate::sync::tests::sync_transport_tests::ScriptedHttp;
use crate::test_support::FixedClock;

const ROOT: RootAdminContext = RootAdminContext::new(true);

/// The cursor of the next page, or `None` if there is none or no pages.
type Answer = Result<Option<String>, SyncError>;
type Client<'a> = AdminHttpClient<'a, ScriptedHttp, FixedClock>;

/// The optional parts of a request, and the text that stands in for a search.
struct Asked {
    cursor: Option<&'static str>,
    limit: Option<u32>,
    search: Option<&'static str>,
    filtered: bool,
}

/// Every request of `admin_root_tests`, in the order of its scripted responses.
fn ask_core(client: &mut Client<'_>, asked: &Asked) -> Vec<Answer> {
    let cursor = asked.cursor.map(str::to_owned);
    let limit = asked.limit;
    let id = |id: &str| asked.filtered.then(|| id.to_owned());
    let organizations = RootOrganizationsQuery {
        cursor: cursor.clone(),
        limit,
        search: asked.search.map(str::to_owned),
    };
    let identities = RootIdentitiesQuery {
        cursor: cursor.clone(),
        fingerprint: id("abcdef0123"),
        limit,
        root_only: asked.filtered.then_some(false),
        user_id: id(USER),
    };
    let blobs = RootPendingBlobDeletionsQuery {
        cursor,
        limit,
        organization_id: id(ORG),
    };
    vec![
        root_list_identities(ROOT, client, &identities).map(|page| page.next_cursor),
        root_get_identity(ROOT, client, USER).map(|_| None),
        root_list_identity_organizations(ROOT, client, USER).map(|_| None),
        root_list_organizations(ROOT, client, &organizations).map(|page| page.next_cursor),
        root_get_organization(ROOT, client, ORG).map(|_| None),
        root_list_organization_identities(ROOT, client, ORG, asked.cursor, limit)
            .map(|page| page.next_cursor),
        root_get_organization_data_usage(ROOT, client, ORG).map(|_| None),
        root_list_data_usage_report(ROOT, client, &organizations).map(|page| page.next_cursor),
        root_list_pending_blob_deletions(ROOT, client, &blobs).map(|_| None),
        root_suspend_identity(ROOT, client, USER).map(|_| None),
        root_lift_identity_suspension(ROOT, client, USER).map(|_| None),
    ]
}

/// Every request of `admin_root_ops_tests`, in the order of its scripted responses.
fn ask_ops(client: &mut Client<'_>, asked: &Asked) -> Vec<Answer> {
    let limit = asked.limit;
    let runs = RootJobRunsQuery {
        cursor: asked.cursor.map(str::to_owned),
        limit,
        status: asked.filtered.then_some(RootJobRunFilter::Failed),
    };
    let audit = RootAuditEventsQuery {
        cursor: asked.cursor.map(str::to_owned),
        limit,
        subject_id: asked.filtered.then(|| USER.to_owned()),
    };
    let mut answers = vec![
        root_get_ops_health_report(ROOT, client).map(|_| None),
        root_list_jobs(ROOT, client).map(|_| None),
        root_list_job_runs(ROOT, client, "billing-sweep", &runs).map(|page| page.next_cursor),
        root_get_job_run(ROOT, client, "billing-sweep", "run-1").map(|_| None),
    ];
    #[cfg(feature = "billing")]
    answers.extend([
        root_list_organization_revenuecat_events(ROOT, client, ORG, asked.cursor, limit)
            .map(|page| page.next_cursor),
        root_list_revenuecat_events_report(
            ROOT,
            client,
            asked.cursor,
            limit,
            asked
                .filtered
                .then_some(RootRevenuecatDisposition::Unmatched),
        )
        .map(|page| page.next_cursor),
    ]);
    answers.push(root_list_audit_events(ROOT, client, &audit).map(|page| page.next_cursor));
    answers
}

/// A set of requests, and the scripted responses to them.
#[derive(Clone, Copy)]
struct Requests {
    ask: fn(&mut Client<'_>, &Asked) -> Vec<Answer>,
    responses: fn() -> Vec<HttpResponse>,
}

const CORE: Requests = Requests {
    ask: ask_core,
    responses: scripted_root_core_responses,
};
const OPS: Requests = Requests {
    ask: ask_ops,
    responses: scripted_root_ops_responses,
};

impl Requests {
    /// The answers, and the addresses that were asked for below the API's origin.
    fn exchange(self, asked: &Asked) -> (Vec<Answer>, Vec<String>) {
        self.exchange_with((self.responses)(), asked)
    }

    fn exchange_with(
        self,
        responses: Vec<HttpResponse>,
        asked: &Asked,
    ) -> (Vec<Answer>, Vec<String>) {
        let clock = FixedClock(1_765_000_000_000);
        let mut http = ScriptedHttp::new(responses);
        let mut client = test_admin_client(&mut http, &clock, USER, "tok-root");
        let answers = (self.ask)(&mut client, asked);
        drop(client);
        let paths = http
            .seen
            .iter()
            .map(|request| {
                let path = request.url.strip_prefix(TEST_API_ORIGIN).unwrap();
                path.replace(ORG, "ORG").replace(USER, "USER")
            })
            .collect();
        (answers, paths)
    }

    /// The answers if the value at `pointer` of response `index` is another one.
    fn answers_if(self, index: usize, pointer: &str, value: Value) -> Vec<Answer> {
        let mut responses = (self.responses)();
        let mut body: Value = serde_json::from_slice(&responses[index].body).unwrap();
        *body.pointer_mut(pointer).unwrap() = value;
        responses[index].body = serde_json::to_vec(&body).unwrap();
        self.exchange_with(responses, &PLAIN).0
    }
}

const PLAIN: Asked = Asked {
    cursor: None,
    limit: None,
    search: None,
    filtered: false,
};

#[test]
fn root_requests_name_their_page_and_filters() {
    let asked = Asked {
        cursor: Some("c/1 +é"),
        limit: Some(7),
        search: Some("a&b=c"),
        filtered: true,
    };
    let (answers, paths) = CORE.exchange(&asked);
    assert!(answers.iter().all(Result::is_ok), "{answers:?}");
    let page = "cursor=c%2F1%20%2B%C3%A9&limit=7";
    assert_eq!(
        paths,
        [
            "/root/identities?cursor=c%2F1%20%2B%C3%A9&fingerprint=abcdef0123&limit=7&rootOnly=false&userId=USER",
            "/root/identities/USER",
            "/root/identities/USER/organizations",
            &format!("/root/organizations?{page}&search=a%26b%3Dc"),
            "/root/organizations/ORG",
            &format!("/root/organizations/ORG/identities?{page}"),
            "/root/organizations/ORG/data-usage",
            &format!("/root/reports/data-usage?{page}&search=a%26b%3Dc"),
            &format!("/root/blobs/pending-deletion?{page}&organizationId=ORG"),
            "/root/identities/USER/suspension",
            "/root/identities/USER/suspension",
        ]
    );

    let (answers, paths) = OPS.exchange(&asked);
    assert!(answers.iter().all(Result::is_ok), "{answers:?}");
    let mut expected = vec![
        "/root/reports/ops-health".to_owned(),
        "/root/jobs".to_owned(),
        format!("/root/jobs/billing-sweep/runs?{page}&status=failed"),
        "/root/jobs/billing-sweep/runs/run-1".to_owned(),
    ];
    #[cfg(feature = "billing")]
    expected.extend([
        format!("/root/organizations/ORG/revenuecat-events?{page}"),
        format!("/root/reports/revenuecat-events?{page}&disposition=unmatched"),
    ]);
    expected.push(format!("/root/audit-events?{page}&subjectId=USER"));
    assert_eq!(paths, expected);
}

#[test]
fn root_requests_leave_out_what_is_absent_or_empty() {
    let empty = Asked {
        cursor: Some(""),
        search: Some(""),
        ..PLAIN
    };
    let [mut core, ops] = [CORE, OPS].map(|requests| {
        let (answers, paths) = requests.exchange(&PLAIN);
        assert!(answers.iter().all(Result::is_ok), "{answers:?}");
        assert_eq!(paths.len(), answers.len());
        assert!(paths.iter().all(|path| !path.contains('?')), "{paths:?}");
        paths
    });
    let (answers, paths) = OPS.exchange(&empty);
    assert!(answers.iter().all(Result::is_ok), "{answers:?}");
    assert_eq!(paths, ops);

    // The list of pending blob deletions refuses an empty cursor and asks nothing.
    let blobs = 8;
    let mut responses = scripted_root_core_responses();
    responses.remove(blobs);
    core.remove(blobs);
    let (mut answers, paths) = CORE.exchange_with(responses, &empty);
    let refused = answers.remove(blobs).unwrap_err().to_string();
    assert!(
        refused.contains("cursor must be 1..=512 bytes"),
        "{refused}"
    );
    assert!(answers.iter().all(Result::is_ok), "{answers:?}");
    assert_eq!(paths, core);
}

#[test]
fn root_pages_carry_the_cursor_of_the_next_page() {
    let mut pages = 0;
    for requests in [CORE, OPS] {
        for (index, response) in (requests.responses)().iter().enumerate() {
            let body: Value = serde_json::from_slice(&response.body).unwrap();
            if body.get("nextCursor").is_some() {
                pages += 1;
                let answers = requests.answers_if(index, "/nextCursor", json!("page-2"));
                assert_eq!(answers[index].as_ref().unwrap().as_deref(), Some("page-2"));
            }
        }
    }
    assert_eq!(pages, if cfg!(feature = "billing") { 8 } else { 6 });
}

/// Changes one value of one response, and expects only that answer to be refused.
fn assert_refused(requests: Requests, index: usize, pointer: &str, value: Value, refusal: &str) {
    let answers = requests.answers_if(index, pointer, value);
    for (at, answer) in answers.iter().enumerate() {
        match answer {
            Err(SyncError::Protocol(message)) if at == index => {
                assert!(message.contains(refusal), "{pointer}: {message}");
            }
            answer => assert!(answer.is_ok() && at != index, "{pointer}: {answer:?}"),
        }
    }
}

#[test]
fn root_answers_with_unknown_words_are_refused() {
    for (requests, index, pointer, refusal) in [
        (
            CORE,
            2,
            "/organizations/0/roster/status",
            "root roster status",
        ),
        (OPS, 1, "/jobs/0/schedule/timezone", "job schedule timezone"),
        (OPS, 1, "/jobs/0/health", "job health"),
        (OPS, 2, "/runs/0/status", "job run status"),
        (OPS, 3, "/steps/0/status", "job step status"),
        (OPS, 3, "/output/lines/0/level", "job output level"),
    ] {
        let refusal = format!("invalid {refusal} 'gone'");
        assert_refused(requests, index, pointer, json!("gone"), &refusal);
    }
    let purges = json!([{ "organizationId": ORG, "status": "gone" }]);
    assert_refused(
        OPS,
        0,
        "/purges/rows",
        purges,
        "invalid purge issue status 'gone'",
    );
    #[cfg(feature = "billing")]
    {
        let seats = json!([{ "organizationId": ORG, "conditions": ["failing", "slow"] }]);
        assert_refused(
            OPS,
            0,
            "/seatSync/rows",
            seats,
            "invalid seatSync condition",
        );
        let role = "invalid RevenueCat event role 'gone'";
        assert_refused(OPS, 4, "/events/0/role", json!("gone"), role);
    }
}

#[test]
fn root_answers_with_empty_names_are_refused() {
    let addresses = "ipAddresses must contain non-empty strings";
    assert_refused(CORE, 1, "/sessions/0/ipAddresses/0", json!(""), addresses);
    let steps = "failedSteps entries must be non-empty";
    assert_refused(OPS, 2, "/runs/0/failedSteps", json!([""]), steps);
}
