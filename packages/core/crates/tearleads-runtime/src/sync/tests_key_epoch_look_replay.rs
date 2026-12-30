//! Regression test verifying that a `user_key_epoch_changed` hint arriving
//! while a shared-org key look is in flight is NOT swallowed into that look's
//! finished `reasons_json`, and instead wakes a follow-up look immediately.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::device_enrollments::mark_pending_personal_org_rotation;
use tearleads_client::repos::key_looks::get_organization_key_look;
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::hex_lower;

use super::runtime_tests::{CAROL, CLUB_ORG, TEAM_ORG, connect_with_orgs, seed_due_org};
use super::trigger_tests::{
    advance_and_expect_device_state_look, connect_settled_org, enrolled_sync_install,
    send_key_epoch_hint, shared_rotation_due_at,
};
use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::auth::tests_remote_pairing_fixtures::TEST_USER_ID;
use crate::host_bridge::HostStoragePort;
use crate::org::tests_remote_unanswered_rotation::{Install, pending};

fn seed_team_members_group_wrap(install: &Install) {
    let mut storage = HostStoragePort::new(&install.host);
    storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "organization_read_model_state"
                    (organization_id, cursor, profile_document_id, member_group_id,
                     member_group_state_hash, organization_state_hash,
                     organization_state_version, organization_key_epoch,
                     organization_key_fingerprint, organization_member_count, updated_at)
                    VALUES (?1, 'cur-1', NULL, 'grp-members', 'h1', 'h2', 1, 1, 'fp', 2,
                            '2026-01-01T00:00:00Z')"#
                .to_owned(),
            bindings: vec![SqlValue::Text(TEAM_ORG.to_owned())],
        })
        .unwrap();
    let bundle = PrincipalPolicyBundle {
        principal_type: "group".to_owned(),
        principal_id: "grp-members".to_owned(),
        state_hash: hex_lower(&sha256_bytes(b"grp-members:1")),
        is_current: true,
        identity_bundle_format: 1,
        current_state_json: "{}".to_owned(),
        current_payload_json: "{}".to_owned(),
        current_projection_json: "[]".to_owned(),
        current_grants_json: "[]".to_owned(),
        current_member_envelopes_json: json!([
            { "userId": TEST_USER_ID, "userKeyEpoch": 1 },
            { "userId": CAROL, "userKeyEpoch": 1 }
        ])
        .to_string(),
        previous_states_json: "[]".to_owned(),
        updated_at: "2026-01-01T00:00:00Z".to_owned(),
    };
    save_current_principal_policy_bundle(&mut storage, &bundle, 1, Some(0), None, &[]).unwrap();
}

#[test]
fn mid_flight_key_epoch_hint_during_look_is_not_swallowed_and_wakes_followup_look() {
    let (_keys, mut server, mut laptop) = enrolled_sync_install();

    seed_due_org(&laptop.host, TEAM_ORG);
    seed_team_members_group_wrap(&laptop);
    connect_with_orgs(&mut laptop, &[(TEAM_ORG, false)]);

    // Start the initial look (before any key-epoch hint arrived).
    laptop.host.advance_ms(50);
    let started = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    let req1 = pending(&started).expect("step 1 must read own device states");
    assert!(req1.url.contains("/auth/device-states/"), "{}", req1.url);

    // While the look is in flight, Carol opens epoch 2 and the WS hint arrives.
    send_key_epoch_hint(&mut laptop, CAROL, 2);

    // Finish step 1 (device states) -> yields step 2 (organization policy).
    let path1 = req1.url.trim_start_matches("https://api.tearleads.test");
    let (status1, body1) = server.handle("GET", path1, &Value::Null);
    let step2 = deliver_json(&laptop.host, &mut laptop.state, req1.id, status1, &body1);
    let req2 = pending(&step2).expect("step 2 must fetch organization policy");
    assert!(
        req2.url
            .contains(&format!("/principals/organization/{TEAM_ORG}/policy")),
        "{}",
        req2.url
    );

    // Finish step 2 with a non-transient 403 refusal so `record_finished_key_look`
    // runs BOTH the initial-facts capture AND the `!refusals.is_empty()` re-read.
    let _ = deliver_json(
        &laptop.host,
        &mut laptop.state,
        req2.id,
        403,
        &json!({ "error": "forbidden" }),
    );

    // The finished look MUST NOT mark `carol:named:2` as already handled.
    let stored = get_organization_key_look(
        &mut HostStoragePort::new(&laptop.host),
        TEAM_ORG,
        TEST_USER_ID,
    )
    .unwrap()
    .expect("finished look row must be saved");
    assert!(
        !stored.reasons_json.contains("carol:named:2"),
        "mid-flight hint must not be recorded in the finishing look's reasons: {}",
        stored.reasons_json
    );

    // The mid-flight hint armed a follow-up look; advancing min_interval starts it!
    assert!(
        shared_rotation_due_at(&laptop).is_some(),
        "mid-flight hint must arm follow-up look"
    );
    advance_and_expect_device_state_look(
        &mut laptop,
        250,
        "follow-up look must start for carol:named:2",
    );
}

#[test]
fn own_user_hint_arms_personal_rotation_and_storage_error_wakes_followed_orgs() {
    let (_keys, _server, mut laptop) = enrolled_sync_install();
    connect_settled_org(&mut laptop, CLUB_ORG, &json!([]));

    // Own-user hint arms personal_org_rotation (observed as WaitingQuiet while HTTP is busy).
    mark_pending_personal_org_rotation(
        &mut HostStoragePort::new(&laptop.host),
        "https://api.tearleads.test",
        TEST_USER_ID,
        2,
        "2026-01-01T00:00:00Z",
    )
    .unwrap();
    laptop.state.sync.as_mut().unwrap().session_root_binding = Some((
        TEST_USER_ID.to_owned(),
        CLUB_ORG.to_owned(),
        "root-1".to_owned(),
    ));
    let personal_due = |inst: &Install| {
        inst.state
            .sync
            .as_ref()
            .unwrap()
            .personal_org_rotation
            .due_at_ms_for(Some(TEST_USER_ID), true)
    };
    assert_eq!(personal_due(&laptop), None);
    let read_id = laptop.start_read_model_sync(CLUB_ORG);
    send_key_epoch_hint(&mut laptop, TEST_USER_ID, 2);
    assert!(
        personal_due(&laptop).is_some(),
        "own-user hint must arm personal_org_rotation"
    );
    let _ = laptop.deliver_transient_error(read_id);

    // Storage lookup failure falls back to waking followed orgs so no wake-up is lost.
    HostStoragePort::new(&laptop.host)
        .exec(&SqlQuery {
            sql: r#"DROP TABLE "organization_read_model_directory_users""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    send_key_epoch_hint(&mut laptop, "dave", 2);
    assert!(
        shared_rotation_due_at(&laptop).is_some(),
        "directory lookup error must fall back to waking followed orgs"
    );
}
