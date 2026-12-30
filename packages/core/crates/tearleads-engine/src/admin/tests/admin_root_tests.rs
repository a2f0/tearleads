#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpMethod;

use crate::admin::http::AdminHttpClient;
use crate::admin::root::{
    RootAdminContext, RootAuditEventsQuery, RootIdentitiesQuery, RootJobRunsQuery,
    RootOrganizationsQuery, RootPendingBlobDeletionsQuery, root_get_identity, root_get_job_run,
    root_get_ops_health_report, root_get_organization, root_get_organization_data_usage,
    root_lift_identity_suspension, root_list_audit_events, root_list_data_usage_report,
    root_list_identities, root_list_identity_organizations, root_list_job_runs, root_list_jobs,
    root_list_organization_identities, root_list_organizations, root_list_pending_blob_deletions,
    root_suspend_identity,
};
#[cfg(feature = "billing")]
use crate::admin::root::{
    root_list_organization_revenuecat_events, root_list_revenuecat_events_report,
};
use crate::sync::SyncError;
use crate::sync::http::SessionContext;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::FixedClock;

pub(crate) const ROOT_TEST_ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
pub(crate) const ROOT_TEST_USER_ID: &str = "22222222-2222-4222-8222-222222222222";
pub(crate) const ROOT_TEST_NOW_ISO: &str = "2026-04-01T12:00:00.000Z";

pub(crate) fn root_admin_client<'a>(
    http: &'a mut ScriptedHttp,
    clock: &'a FixedClock,
) -> AdminHttpClient<'a, ScriptedHttp, FixedClock> {
    let mut client = AdminHttpClient::new("https://api.tearleads.test", http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: ROOT_TEST_USER_ID.to_owned(),
            token: "tok-root".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    client
}

pub(crate) fn root_test_fp() -> String {
    "a".repeat(64)
}

fn identity_json(suspended_at: Option<&str>) -> Value {
    json!({
        "userId": ROOT_TEST_USER_ID,
        "defaultOrganizationId": ROOT_TEST_ORG_ID,
        "signingKeyFingerprint": root_test_fp(),
        "isRoot": false,
        "createdAt": ROOT_TEST_NOW_ISO,
        "lastActiveAt": ROOT_TEST_NOW_ISO,
        "registrationSourceIpAddress": "198.51.100.1",
        "suspendedAt": suspended_at,
    })
}

fn roster_json() -> Value {
    json!({
        "status": "active",
        "holdsSeat": true,
        "joinedAt": ROOT_TEST_NOW_ISO,
        "disabledAt": Value::Null,
        "syncPausedAt": Value::Null,
    })
}

fn usage_json() -> Value {
    json!({
        "organizationId": ROOT_TEST_ORG_ID,
        "blobs": { "blobCount": 1, "byteLength": 100 },
        "documents": {
            "breakdown": [
                { "category": "containerMetadata", "byteLength": 10, "documentCount": 1, "updateCount": 1 },
                { "category": "rosterProfiles", "byteLength": 20, "documentCount": 1, "updateCount": 1 },
                { "category": "organizationMetadata", "byteLength": 30, "documentCount": 1, "updateCount": 1 },
                { "category": "user", "byteLength": 40, "documentCount": 1, "updateCount": 1 },
            ],
            "byteLength": 100,
            "documentCount": 4,
            "updateCount": 4,
        },
        "totalByteLength": 200,
    })
}

fn assert_forbidden<T: std::fmt::Debug>(res: &Result<T, SyncError>) {
    assert!(
        matches!(
            res,
            Err(SyncError::HttpStatus(http))
                if http.status == 403 && http.code.as_deref() == Some("root_access_required")
        ),
        "expected 403 root_access_required, got {res:?}"
    );
}

#[test]
fn non_root_context_refuses_all_eighteen_endpoints_locally_without_http() {
    let clock = FixedClock(1_765_000_000_000);
    let mut http = ScriptedHttp::new(vec![]);
    let mut client = root_admin_client(&mut http, &clock);
    let non_root = RootAdminContext::new(false);

    assert_forbidden(&root_list_identities(
        non_root,
        &mut client,
        &RootIdentitiesQuery::default(),
    ));
    assert_forbidden(&root_get_identity(non_root, &mut client, ROOT_TEST_USER_ID));
    assert_forbidden(&root_list_identity_organizations(
        non_root,
        &mut client,
        ROOT_TEST_USER_ID,
    ));
    assert_forbidden(&root_list_organizations(
        non_root,
        &mut client,
        &RootOrganizationsQuery::default(),
    ));
    assert_forbidden(&root_get_organization(
        non_root,
        &mut client,
        ROOT_TEST_ORG_ID,
    ));
    assert_forbidden(&root_list_organization_identities(
        non_root,
        &mut client,
        ROOT_TEST_ORG_ID,
        None,
        None,
    ));
    assert_forbidden(&root_get_organization_data_usage(
        non_root,
        &mut client,
        ROOT_TEST_ORG_ID,
    ));
    assert_forbidden(&root_list_data_usage_report(
        non_root,
        &mut client,
        &RootOrganizationsQuery::default(),
    ));
    assert_forbidden(&root_list_pending_blob_deletions(
        non_root,
        &mut client,
        &RootPendingBlobDeletionsQuery::default(),
    ));
    assert_forbidden(&root_get_ops_health_report(non_root, &mut client));
    assert_forbidden(&root_list_jobs(non_root, &mut client));
    assert_forbidden(&root_list_job_runs(
        non_root,
        &mut client,
        "billing-sweep",
        &RootJobRunsQuery::default(),
    ));
    assert_forbidden(&root_get_job_run(
        non_root,
        &mut client,
        "billing-sweep",
        "run-1",
    ));
    #[cfg(feature = "billing")]
    {
        assert_forbidden(&root_list_organization_revenuecat_events(
            non_root,
            &mut client,
            ROOT_TEST_ORG_ID,
            None,
            None,
        ));
        assert_forbidden(&root_list_revenuecat_events_report(
            non_root,
            &mut client,
            None,
            None,
            None,
        ));
    }
    assert_forbidden(&root_list_audit_events(
        non_root,
        &mut client,
        &RootAuditEventsQuery::default(),
    ));
    assert_forbidden(&root_suspend_identity(
        non_root,
        &mut client,
        ROOT_TEST_USER_ID,
    ));
    assert_forbidden(&root_lift_identity_suspension(
        non_root,
        &mut client,
        ROOT_TEST_USER_ID,
    ));
    drop(client);
    assert_eq!(
        http.seen.len(),
        0,
        "non-root guard must fail closed before HTTP"
    );
}

#[test]
fn root_query_validation_rejects_malformed_inputs_before_http() {
    let clock = FixedClock(1_765_000_000_000);
    let mut http = ScriptedHttp::new(vec![]);
    let mut client = root_admin_client(&mut http, &clock);
    let root = RootAdminContext::new(true);

    assert!(
        root_list_identities(
            root,
            &mut client,
            &RootIdentitiesQuery {
                fingerprint: Some("abc".to_owned()),
                ..Default::default()
            }
        )
        .is_err()
    );
    assert!(
        root_list_identities(
            root,
            &mut client,
            &RootIdentitiesQuery {
                fingerprint: Some("ABCDEF01".to_owned()),
                ..Default::default()
            }
        )
        .is_err()
    );
    assert!(
        root_list_organizations(
            root,
            &mut client,
            &RootOrganizationsQuery {
                limit: Some(201),
                ..Default::default()
            }
        )
        .is_err()
    );
    assert!(root_get_identity(root, &mut client, "not-a-uuid").is_err());
    assert!(
        root_list_job_runs(root, &mut client, "Bad_Job", &RootJobRunsQuery::default()).is_err()
    );
    drop(client);
    assert_eq!(http.seen.len(), 0);
}

fn scripted_root_core_responses() -> Vec<tearleads_client::ports::HttpResponse> {
    let org_summary = json!({
        "organizationId": ROOT_TEST_ORG_ID,
        "createdAt": ROOT_TEST_NOW_ISO,
        "billingStatus": "active",
    });
    vec![
        json_resp(
            200,
            &json!({ "identities": [identity_json(None)], "nextCursor": "c1" }),
        ),
        json_resp(
            200,
            &json!({
                "identity": identity_json(None),
                "sessions": [{
                    "id": "b".repeat(64),
                    "createdAt": ROOT_TEST_NOW_ISO,
                    "lastActiveAt": ROOT_TEST_NOW_ISO,
                    "ipAddresses": ["198.51.100.1"],
                    "lastActiveIp": "198.51.100.1",
                    "signingKeyFingerprint": root_test_fp(),
                }],
            }),
        ),
        json_resp(
            200,
            &json!({
                "organizations": [{
                    "organizationId": ROOT_TEST_ORG_ID,
                    "createdAt": ROOT_TEST_NOW_ISO,
                    "isDefaultOrganization": true,
                    "roster": roster_json(),
                    "billing": {
                        "status": "active",
                        "seatCount": 5,
                        "provider": "revenuecat",
                        "trialEndsAt": Value::Null,
                        "currentPeriodEndsAt": "2026-05-01T00:00:00Z",
                        "disabledAt": Value::Null,
                        "purgeAfter": Value::Null,
                        "purgedAt": Value::Null,
                    },
                }],
            }),
        ),
        json_resp(
            200,
            &json!({ "organizations": [org_summary], "nextCursor": Value::Null }),
        ),
        json_resp(
            200,
            &json!({
                "organization": org_summary,
                "overview": {
                    "adminGroupId": "g-adm",
                    "memberGroupId": "g-mem",
                    "activeMemberCount": 2,
                    "disabledMemberCount": 0,
                    "syncPausedMemberCount": 0,
                    "openSeatAssignmentCount": 2,
                },
                "billing": Value::Null,
                "stripe": Value::Null,
                "history": [],
            }),
        ),
        json_resp(
            200,
            &json!({
                "identities": [{ "identity": identity_json(None), "roster": roster_json() }],
                "nextCursor": Value::Null,
            }),
        ),
        json_resp(200, &usage_json()),
        json_resp(
            200,
            &json!({
                "organizations": [{ "organization": org_summary, "dataUsage": usage_json() }],
                "nextCursor": Value::Null,
            }),
        ),
        json_resp(200, &json!({ "blobs": [], "nextAfterId": Value::Null })),
        json_resp(
            200,
            &json!({ "identity": identity_json(Some(ROOT_TEST_NOW_ISO)) }),
        ),
        json_resp(200, &json!({ "identity": identity_json(None) })),
    ]
}

fn assert_root_usage_and_suspension(
    root: RootAdminContext,
    client: &mut AdminHttpClient<'_, ScriptedHttp, FixedClock>,
) {
    assert_eq!(
        root_get_organization_data_usage(root, client, ROOT_TEST_ORG_ID)
            .unwrap()
            .total_byte_length,
        200
    );
    assert_eq!(
        root_list_data_usage_report(root, client, &RootOrganizationsQuery::default())
            .unwrap()
            .organizations
            .len(),
        1
    );
    assert_eq!(
        root_list_pending_blob_deletions(
            root,
            client,
            &RootPendingBlobDeletionsQuery {
                organization_id: Some(ROOT_TEST_ORG_ID.to_owned()),
                limit: Some(50),
                ..Default::default()
            }
        )
        .unwrap()
        .blobs
        .len(),
        0
    );
    assert!(
        root_suspend_identity(root, client, ROOT_TEST_USER_ID)
            .unwrap()
            .suspended_at
            .is_some()
    );
    assert!(
        root_lift_identity_suspension(root, client, ROOT_TEST_USER_ID)
            .unwrap()
            .suspended_at
            .is_none()
    );
}

#[test]
fn root_identities_organizations_usage_pending_blobs_and_suspension() {
    let clock = FixedClock(1_765_000_000_000);
    let mut http = ScriptedHttp::new(scripted_root_core_responses());
    let mut client = root_admin_client(&mut http, &clock);
    let root = RootAdminContext::new(true);

    let id_q = RootIdentitiesQuery {
        fingerprint: Some("aaaaaaaa".to_owned()),
        limit: Some(10),
        root_only: Some(true),
        ..Default::default()
    };
    assert_eq!(
        root_list_identities(root, &mut client, &id_q)
            .unwrap()
            .identities
            .len(),
        1
    );
    assert_eq!(
        root_get_identity(root, &mut client, ROOT_TEST_USER_ID)
            .unwrap()
            .sessions
            .len(),
        1
    );
    assert_eq!(
        root_list_identity_organizations(root, &mut client, ROOT_TEST_USER_ID)
            .unwrap()
            .len(),
        1
    );
    let org_q = RootOrganizationsQuery {
        search: Some("1111".to_owned()),
        limit: Some(20),
        ..Default::default()
    };
    assert_eq!(
        root_list_organizations(root, &mut client, &org_q)
            .unwrap()
            .organizations
            .len(),
        1
    );
    assert_eq!(
        root_get_organization(root, &mut client, ROOT_TEST_ORG_ID)
            .unwrap()
            .overview
            .active_member_count,
        2
    );
    assert_eq!(
        root_list_organization_identities(root, &mut client, ROOT_TEST_ORG_ID, None, Some(50))
            .unwrap()
            .identities
            .len(),
        1
    );
    assert_root_usage_and_suspension(root, &mut client);
    drop(client);
    assert_eq!(http.seen.len(), 11);
    assert_eq!(http.seen[9].method, HttpMethod::Put);
    assert_eq!(http.seen[10].method, HttpMethod::Delete);
}
