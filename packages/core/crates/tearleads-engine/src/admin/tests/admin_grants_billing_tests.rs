#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpMethod;

use super::admin_policy_tests::TestIdentityKeys;
use super::{TEST_API_ORIGIN, test_admin_client};
#[cfg(feature = "billing")]
use crate::admin::org_billing::{
    NativeSubscriptionStore, OrganizationBillingStatus, OrganizationBillingSubscriptionSource,
    OrganizationNativePurchaseEligibility, OrganizationNativePurchaseIneligibilityReason,
    StripePlanChange, SyncBillingTierId, cancel_stripe_subscription, change_stripe_plan,
    check_native_purchase_eligibility, claim_native_organization_subscription,
    create_stripe_checkout, create_stripe_checkout_session, get_organization_billing,
    get_organization_billing_history, get_organization_billing_management_url,
    get_stripe_checkout_options, resolve_organization_billing_view, start_organization_trial,
};
use crate::admin::org_grants::{
    list_organization_memberships, set_organization_roster_two_factor,
    update_organization_membership, update_organization_profile,
    update_organization_roster_profile,
};
use crate::admin::org_leave::{
    OrganizationLeaveMembersHead, file_organization_leave_request, sign_organization_leave_request,
    verify_organization_leave_request, withdraw_organization_leave_request,
};
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TestRng};

const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const USER_ID: &str = "22222222-2222-4222-8222-222222222222";
const MEMBERS_GRP: &str = "33333333-3333-4333-8333-333333333333";
const NOW_ISO: &str = "2026-04-01T12:00:00.000Z";

/// The requests that were sent, one on each line: its method and path.
fn sent(http: &ScriptedHttp) -> String {
    let line = |method: &HttpMethod, url: &str| {
        let path = url.strip_prefix(TEST_API_ORIGIN).unwrap();
        format!(
            "{method:?} {}
",
            path.replace(ORG_ID, "ORG").replace(USER_ID, "USER")
        )
    };
    http.seen
        .iter()
        .map(|request| line(&request.method, &request.url))
        .collect()
}

fn sample_roster_user(two_factor: bool) -> Value {
    json!({
        "userId": USER_ID,
        "status": "active",
        "isPersonalOrganizationOwner": false,
        "isSelf": true,
        "twoFactorRequired": two_factor,
        "signingKeyFingerprint": "a".repeat(64),
        "encapsulationKeyFingerprint": "b".repeat(64),
        "profileDocumentId": "doc-prof-1",
        "leaveRequest": Value::Null,
        "createdAt": NOW_ISO,
        "joinedAt": NOW_ISO,
        "updatedAt": NOW_ISO,
        "disabledAt": Value::Null,
        "disabledByUserId": Value::Null,
    })
}

#[cfg(feature = "billing")]
fn sample_billing_json(status: &str, seat_count: u64, has_seat: bool) -> Value {
    json!({
        "organizationId": ORG_ID,
        "activeMemberCount": 2,
        "assignedSeatCount": i32::from(has_seat),
        "assignedUserIds": if has_seat { json!([USER_ID]) } else { json!([]) },
        "currentUserHasSyncSeat": has_seat,
        "status": status,
        "trialEndsAt": if status == "trialing" { json!("2026-04-04T00:00:00.000Z") } else { Value::Null },
        "provider": "revenuecat",
        "canCancelDirectly": true,
        "subscriptionSource": "stripe",
        "currentPeriodStartsAt": "2026-03-01T00:00:00.000Z",
        "currentPeriodEndsAt": "2026-05-01T00:00:00.000Z",
        "seatCount": seat_count,
        "pendingSeatCount": 5,
        "disabledAt": Value::Null,
        "purgeAfter": Value::Null,
    })
}

#[test]
fn profile_roster_two_factor_memberships_and_signed_leave_requests() {
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(77);
    let user = TestIdentityKeys::generate(&mut rng, USER_ID);

    let membership_json = json!({
        "organizationId": ORG_ID,
        "isPersonalOrganizationOwner": false,
        "syncPaused": true,
        "leaveRequestedAt": NOW_ISO,
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({ "organizationId": ORG_ID, "profileDocumentId": "doc-org-1" }),
        ),
        json_resp(200, &sample_roster_user(false)),
        json_resp(200, &sample_roster_user(true)),
        json_resp(
            200,
            &json!({ "memberships": [membership_json], "revision": "rev-9" }),
        ),
        json_resp(200, &membership_json),
        json_resp(200, &membership_json),
        json_resp(
            200,
            &json!({
                "organizationId": ORG_ID,
                "isPersonalOrganizationOwner": false,
                "syncPaused": true,
                "leaveRequestedAt": Value::Null,
            }),
        ),
    ]);
    let mut client = test_admin_client(&mut http, &clock, USER_ID, "tok-gb");

    // Profile, roster profile, and 2FA toggle.
    let prof = update_organization_profile(&mut client, ORG_ID, Some("doc-org-1")).unwrap();
    assert_eq!(prof.profile_document_id.as_deref(), Some("doc-org-1"));
    let roster =
        update_organization_roster_profile(&mut client, ORG_ID, USER_ID, Some("doc-prof-1"))
            .unwrap();
    assert!(!roster.two_factor_required);
    let tfa = set_organization_roster_two_factor(&mut client, ORG_ID, USER_ID, true).unwrap();
    assert!(tfa.two_factor_required);

    // Memberships & syncPaused toggle + signed leave requests.
    assert_memberships_and_leave_requests(&mut client, &mut rng, &user);
    drop(client);
    assert_eq!(
        sent(&http),
        "\
Put /organizations/ORG/profile
Put /organizations/ORG/roster/USER
Put /organizations/ORG/roster/USER/two-factor
Get /organization-memberships
Put /organization-memberships/ORG
Put /organization-memberships/ORG/leave-request
Delete /organization-memberships/ORG/leave-request
"
    );
}

fn assert_memberships_and_leave_requests(
    client: &mut SyncHttpClient<'_, ScriptedHttp, FixedClock>,
    rng: &mut TestRng,
    user: &TestIdentityKeys,
) {
    let list = list_organization_memberships(client).unwrap();
    assert_eq!(list.revision, "rev-9");
    assert_eq!(list.memberships.len(), 1);
    let updated = update_organization_membership(client, ORG_ID, true).unwrap();
    assert!(updated.sync_paused);

    let leave = sign_organization_leave_request(
        rng,
        &user.signer(),
        ORG_ID,
        NOW_ISO,
        &OrganizationLeaveMembersHead {
            principal_id: MEMBERS_GRP.to_owned(),
            version: 3,
            key_epoch: 2,
            state_hash: "d".repeat(64),
            key_fingerprint: "e".repeat(64),
        },
    )
    .unwrap();
    verify_organization_leave_request(&leave, ORG_ID, USER_ID, MEMBERS_GRP, &user.dsa_pk).unwrap();
    let mut tampered = leave.clone();
    tampered.members_head.version = 99;
    assert!(
        verify_organization_leave_request(&tampered, ORG_ID, USER_ID, MEMBERS_GRP, &user.dsa_pk)
            .is_err()
    );
    assert!(
        verify_organization_leave_request(&leave, "wrong-org", USER_ID, MEMBERS_GRP, &user.dsa_pk)
            .is_err()
    );
    let mut bad_leave_json = leave.to_json();
    bad_leave_json["membersHead"]["stateHash"] = json!("not-64-hex");
    assert!(matches!(
        crate::admin::org_leave::OrganizationLeaveRequest::from_json(&bad_leave_json),
        Err(SyncError::Protocol(_))
    ));

    let filed = file_organization_leave_request(client, &leave).unwrap();
    assert_eq!(filed.leave_requested_at.as_deref(), Some(NOW_ISO));
    let withdrawn = withdraw_organization_leave_request(client, ORG_ID).unwrap();
    assert!(withdrawn.leave_requested_at.is_none());
}

#[test]
fn list_organization_memberships_rejects_missing_or_empty_revision() {
    let clock = FixedClock(1_765_000_000_000);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &json!({ "memberships": [] })),
        json_resp(200, &json!({ "memberships": [], "revision": "" })),
    ]);
    let mut client = test_admin_client(&mut http, &clock, USER_ID, "tok-gb");

    assert!(matches!(
        list_organization_memberships(&mut client),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        list_organization_memberships(&mut client),
        Err(SyncError::Protocol(_))
    ));
}

#[cfg(feature = "billing")]
fn scripted_billing_responses() -> Vec<tearleads_client::ports::HttpResponse> {
    let active_json = sample_billing_json("active", 5, true);
    let history_json = json!({
        "organizationId": ORG_ID,
        "entries": [{
            "id": "ev-1", "category": "invoice", "provider": "stripe",
            "environment": "production", "eventType": "invoice.paid",
            "outcome": "applied", "occurredAt": NOW_ISO,
            "productId": Value::Null, "transactionId": Value::Null,
            "invoiceId": "in_1", "subscriptionId": "sub_1",
            "billingReason": "subscription_cycle", "seatCount": 5, "seatDelta": 4,
            "activeSeatCount": 1, "priceId": "price_team_5", "unitAmount": 1000,
            "currency": "usd", "interval": "month", "intervalCount": 1,
            "totalAmount": 1000, "totalCurrency": "usd",
            "periodStartsAt": NOW_ISO, "periodEndsAt": "2026-05-01T00:00:00.000Z",
        }],
    });
    let options_json = json!({
        "options": [{
            "tierId": "team_5", "seatLimit": 5, "priceId": "price_team_5",
            "productName": "Team (up to 5)", "currency": "usd",
            "unitAmount": 1000, "interval": "month", "intervalCount": 1,
        }],
    });
    let bad_seat_json = json!({
        "organizationId": ORG_ID, "activeMemberCount": 1, "assignedSeatCount": 2,
        "assignedUserIds": [USER_ID], "currentUserHasSyncSeat": true,
        "status": "active", "trialEndsAt": Value::Null, "provider": Value::Null,
        "canCancelDirectly": false, "subscriptionSource": Value::Null,
        "currentPeriodStartsAt": Value::Null, "currentPeriodEndsAt": Value::Null,
        "seatCount": 5, "pendingSeatCount": Value::Null,
        "disabledAt": Value::Null, "purgeAfter": Value::Null,
    });
    vec![
        json_resp(200, &active_json),
        json_resp(200, &history_json),
        json_resp(
            200,
            &json!({ "managementUrl": "https://apps.apple.com/account/subscriptions" }),
        ),
        json_resp(200, &json!({ "eligible": true, "reason": Value::Null })),
        json_resp(
            200,
            &json!({ "eligible": false, "reason": "stripe_subscription_conflict" }),
        ),
        json_resp(200, &sample_billing_json("trialing", 5, true)),
        json_resp(200, &active_json),
        json_resp(200, &options_json),
        json_resp(
            200,
            &json!({ "subscriptionId": "sub_1", "clientSecret": "pi_secret" }),
        ),
        json_resp(
            200,
            &json!({ "url": "https://checkout.stripe.com/c/pay/cs_1" }),
        ),
        json_resp(200, &json!({ "cancelAt": 1_777_593_600 })),
        json_resp(200, &json!({ "change": "upgraded" })),
        json_resp(503, &json!({ "error": "stripe not configured" })),
        json_resp(200, &bad_seat_json),
    ]
}

#[cfg(feature = "billing")]
#[test]
fn billing_all_eleven_endpoints_validation_and_view_projection() {
    let clock = FixedClock(1_765_000_000_000);
    let mut http = ScriptedHttp::new(scripted_billing_responses());
    let mut client = test_admin_client(&mut http, &clock, USER_ID, "tok-gb");

    let billing = get_organization_billing(&mut client, ORG_ID).unwrap();
    assert_eq!(billing.status, OrganizationBillingStatus::Active);
    assert_eq!(
        billing.subscription_source,
        Some(OrganizationBillingSubscriptionSource::Stripe)
    );
    assert_eq!(
        get_organization_billing_history(&mut client, ORG_ID)
            .unwrap()
            .entries
            .len(),
        1
    );
    assert!(
        get_organization_billing_management_url(&mut client, ORG_ID)
            .unwrap()
            .is_some()
    );
    assert_eq!(
        check_native_purchase_eligibility(&mut client, ORG_ID, NativeSubscriptionStore::AppStore)
            .unwrap(),
        OrganizationNativePurchaseEligibility::Eligible
    );
    assert_eq!(
        check_native_purchase_eligibility(&mut client, ORG_ID, NativeSubscriptionStore::PlayStore)
            .unwrap(),
        OrganizationNativePurchaseEligibility::Ineligible(
            OrganizationNativePurchaseIneligibilityReason::StripeSubscriptionConflict
        )
    );
    let trial = start_organization_trial(&mut client, ORG_ID).unwrap();
    assert_eq!(trial.status, OrganizationBillingStatus::Trialing);
    let claimed = claim_native_organization_subscription(
        &mut client,
        ORG_ID,
        NativeSubscriptionStore::TestStore,
    )
    .unwrap();
    assert_eq!(claimed.seat_count, 5);

    let opts = get_stripe_checkout_options(&mut client, ORG_ID).unwrap();
    assert_eq!(opts[0].tier_id, SyncBillingTierId::Team5);
    assert_stripe_mutations_and_views(&mut client, &billing, &trial);
    drop(client);
    assert_eq!(
        sent(&http),
        "\
Get /organizations/ORG/billing
Get /organizations/ORG/billing/history
Get /organizations/ORG/billing/management-url
Get /organizations/ORG/billing/native/eligibility?store=app_store
Get /organizations/ORG/billing/native/eligibility?store=play_store
Post /organizations/ORG/billing/trial
Post /organizations/ORG/billing/native/test_store/claim
Get /organizations/ORG/billing/stripe/options
Post /organizations/ORG/billing/stripe/checkout
Post /organizations/ORG/billing/stripe/checkout-session
Post /organizations/ORG/billing/stripe/cancel
Post /organizations/ORG/billing/stripe/plan
Post /organizations/ORG/billing/stripe/plan
Get /organizations/ORG/billing
"
    );
}

/// Answers of the server in which one field holds a name that no one knows.
#[cfg(feature = "billing")]
#[test]
fn billing_answers_with_an_unknown_name_are_refused() {
    type Ask = fn(&mut SyncHttpClient<'_, ScriptedHttp, FixedClock>) -> Option<SyncError>;
    let billing: Ask = |client| get_organization_billing(client, ORG_ID).err();
    let history: Ask = |client| get_organization_billing_history(client, ORG_ID).err();
    let eligibility: Ask = |client| {
        check_native_purchase_eligibility(client, ORG_ID, NativeSubscriptionStore::AppStore).err()
    };
    let options: Ask = |client| get_stripe_checkout_options(client, ORG_ID).err();
    let plan: Ask = |client| change_stripe_plan(client, ORG_ID, "price_team_10", 5).err();
    let clock = FixedClock(1_765_000_000_000);
    let answers = scripted_billing_responses();
    for (ask, answer, field) in [
        (billing, 0, "/status"),
        (billing, 0, "/provider"),
        (billing, 0, "/subscriptionSource"),
        (history, 1, "/entries/0/category"),
        (history, 1, "/entries/0/provider"),
        (history, 1, "/entries/0/outcome"),
        (history, 1, "/entries/0/environment"),
        (eligibility, 4, "/reason"),
        (options, 7, "/options/0/tierId"),
        (plan, 11, "/change"),
    ] {
        let good: Value = serde_json::from_slice(&answers[answer].body).unwrap();
        let mut bad = good.clone();
        *bad.pointer_mut(field).unwrap() = json!("other");
        let mut http = ScriptedHttp::new(vec![json_resp(200, &good), json_resp(200, &bad)]);
        let mut client = test_admin_client(&mut http, &clock, USER_ID, "tok-gb");
        assert!(ask(&mut client).is_none(), "{field}");
        assert!(
            matches!(ask(&mut client), Some(SyncError::Protocol(_))),
            "{field}"
        );
    }

    let mut unnamed = sample_billing_json("active", 5, true);
    unnamed["assignedUserIds"] = json!([""]);
    let mut http = ScriptedHttp::new(vec![json_resp(200, &unnamed)]);
    let mut client = test_admin_client(&mut http, &clock, USER_ID, "tok-gb");
    assert!(matches!(billing(&mut client), Some(SyncError::Protocol(_))));
}

#[cfg(feature = "billing")]
#[test]
fn an_id_that_would_change_the_path_is_refused_before_a_request() {
    let clock = FixedClock(1_765_000_000_000);
    let mut http = ScriptedHttp::new(Vec::new());
    let mut client = test_admin_client(&mut http, &clock, USER_ID, "tok-gb");
    for id in ["", "..", "a/b", "a?b"] {
        assert!(get_organization_billing(&mut client, id).is_err(), "{id}");
        assert!(start_organization_trial(&mut client, id).is_err(), "{id}");
        assert!(
            update_organization_profile(&mut client, id, None).is_err(),
            "{id}"
        );
        for (organization_id, user_id) in [(id, USER_ID), (ORG_ID, id)] {
            assert!(
                set_organization_roster_two_factor(&mut client, organization_id, user_id, true)
                    .is_err(),
                "{id}"
            );
        }
    }
    drop(client);
    assert!(http.seen.is_empty());
}

#[cfg(feature = "billing")]
fn assert_stripe_mutations_and_views(
    client: &mut SyncHttpClient<'_, ScriptedHttp, FixedClock>,
    billing: &crate::admin::org_billing::OrganizationBilling,
    trial: &crate::admin::org_billing::OrganizationBilling,
) {
    let intent = create_stripe_checkout(client, ORG_ID, "price_team_5").unwrap();
    assert_eq!(intent.subscription_id, "sub_1");
    assert!(
        create_stripe_checkout_session(client, ORG_ID, "price_team_5", "https://app.tearleads.com")
            .unwrap()
            .is_some()
    );
    assert_eq!(
        cancel_stripe_subscription(client, ORG_ID).unwrap(),
        Some(1_777_593_600)
    );
    assert_eq!(
        change_stripe_plan(client, ORG_ID, "price_team_10", 5).unwrap(),
        Some(StripePlanChange::Upgraded)
    );
    assert_eq!(
        change_stripe_plan(client, ORG_ID, "price_team_10", 5).unwrap(),
        None
    );
    assert!(matches!(
        get_organization_billing(client, ORG_ID),
        Err(SyncError::Protocol(_))
    ));

    let now_ms = 1_775_044_800_000_i64; // 2026-04-01T12:00:00Z
    let v_active = resolve_organization_billing_view(billing, now_ms);
    assert!(v_active.is_active() && v_active.can_sync && !v_active.needs_attention());

    let v_trial = resolve_organization_billing_view(trial, now_ms);
    assert!(v_trial.is_trialing() && v_trial.can_sync && v_trial.trial_days_remaining() == Some(3));

    let mut no_seat = billing.clone();
    no_seat.current_user_has_sync_seat = false;
    let v_unassigned = resolve_organization_billing_view(&no_seat, now_ms);
    assert!(
        !v_unassigned.can_sync
            && v_unassigned.sync_seat_unavailable()
            && v_unassigned.needs_attention()
    );

    let mut local = billing.clone();
    local.status = OrganizationBillingStatus::Local;
    let v_local = resolve_organization_billing_view(&local, now_ms);
    assert!(v_local.is_local() && !v_local.can_sync && !v_local.needs_attention());
}

#[cfg(feature = "billing")]
#[test]
fn billing_parse_iso_ms_rejects_impossible_dates() {
    use crate::admin::org_billing::parse_iso_ms_for_test as parse_iso_ms;

    assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
    assert_eq!(parse_iso_ms("1970-01-01T00:00:00.5Z"), Some(500));
    assert_eq!(parse_iso_ms("1970-01-01T00:00:00.05Z"), Some(50));
    assert_eq!(parse_iso_ms("1970-01-01T00:00:00.123456Z"), Some(123));
    assert_eq!(parse_iso_ms("1970-01-01T02:30:00+02:30"), Some(0));
    assert_eq!(parse_iso_ms("1969-12-31T19:00:00-05:00"), Some(0));
    assert!(parse_iso_ms("2024-02-29T00:00:00Z").is_some());
    assert!(parse_iso_ms("2000-02-29T00:00:00Z").is_some());
    // Impossible calendar dates must be rejected.
    assert!(parse_iso_ms("2026-02-29T00:00:00Z").is_none());
    assert!(parse_iso_ms("2026-02-31T00:00:00Z").is_none());
    assert!(parse_iso_ms("1900-02-29T00:00:00Z").is_none());
    assert!(parse_iso_ms("2026-04-31T00:00:00Z").is_none());
    assert!(parse_iso_ms("2026-04-00T00:00:00Z").is_none());
    assert!(parse_iso_ms("2026-04-01T24:00:00Z").is_none());
    assert!(parse_iso_ms("2026-04-01T12:00:00.").is_none());
    assert!(parse_iso_ms("2026-04-01T12:00:00+25:00").is_none());
    assert!(parse_iso_ms("+026-01-01T00:00:00Z").is_none());
    assert!(parse_iso_ms("-026-01-01T00:00:00Z").is_none());
}
