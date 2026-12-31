//! What the answers to a sign-in and to a replaced organization leave behind:
//! the page learns of a root only after this install has verified it.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::containers::{upsert_container, upsert_verified_session_root};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_proto::engine::v1::{
    GetOrganizationRootRequest, GetOrganizationRootResponse, RemoteSyncStateReplacement,
    SyncStatus, host_effect::Effect,
};

use crate::WasmEngineState;
use crate::auth::commands_session_root::get_organization_root_core;
use crate::auth::tests_remote_auth_ops::{call_ok, setup_sync};
use crate::auth::tests_remote_pairing_fixtures::RootKeys;
use crate::auth::tests_session_root::{
    answer_projection, ask_root as ask_root_for, name_root, pin_identity, refused_batch,
    remote_root_row, replay_answer, replay_step, root_batch, selected_root, sync_with_root_history,
    verified_root,
};
use crate::documents::tests_foreign_doc_create::install_credentials_with_extra_signer;
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID as LIVE_ROOT;
use crate::remote::tests_remote_reset::{enroll_test_device, pin_founder};
use crate::sync::tests_live_sync::{
    DEV_ID, ORG_ID as LIVE_ORG, USER_ID, acknowledge_open_ws, setup_authed_engine,
    start_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{LiveActor, find_http_effect, know_founder};
use crate::test_host::{self, NativeCallbackHost};

const ORIGIN: &str = "https://api.example";
const USER: &str = "u-1";
/// The user's personal organization: its id is derived from `ROOT`.
const ORG: &str = "401c6dfa-0072-4f03-b8ea-af33d7e612b0";
const ROOT: &str = "33333333-3333-4333-8333-333333333333";
const NOW: &str = "2026-04-02T12:00:00.000Z";

/// Signs in; the server names `served_root`. Returns what the page is told.
fn sign_in(host: &NativeCallbackHost, state: &mut WasmEngineState, served_root: &str) -> Value {
    const CLAIM_TOKEN: &str = "claim-session-root-0123456789abcdef";
    let keys = RootKeys::new();
    let fp = keys.open_identity(host, state);
    let mut req =
        test_host::auth_op_req(tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::Login);
    req.claim_token = Some(CLAIM_TOKEN.to_owned());
    req.install_session = Some(true);
    req.sign_in_only = true;
    req.use_open_root_identity = true;
    req.root_signing_key_fingerprint = Some(fp);
    let started = test_host::remote_auth_proto(host, state, &req);
    let verifying = test_host::deliver_http_json_proto(
        host,
        state,
        test_host::find_proto_http(&started).unwrap().0,
        200,
        &json!({ "challenge": "a".repeat(64) }),
    );
    let (verify, _, _, _) = test_host::find_proto_http(&verifying).unwrap();
    let done = test_host::deliver_http_json_proto(
        host,
        state,
        verify,
        200,
        &json!({
            "authenticated": true, "userId": USER, "token": "tok-2", "wsTicket": "ws-2",
            "organizationId": ORG, "rootContainerId": served_root, "isRoot": false
        }),
    );
    let wf_id = test_host::last_remote_workflow_result(&done)
        .request_id
        .unwrap();
    test_host::take_remote_data_proto(host, state, wf_id, CLAIM_TOKEN)
}

fn bound_root(state: &WasmEngineState) -> Option<&str> {
    let binding = state.sync.as_ref().unwrap().session_root_binding.as_ref();
    binding.map(|(_, _, root)| root.as_str())
}

fn verify_root_of(host: &NativeCallbackHost, organization_id: &str, root_id: &str) {
    upsert_verified_session_root(
        &mut HostStoragePort::new(host),
        &verified_root(organization_id, root_id, USER),
    )
    .unwrap();
}

fn pin_user(host: &NativeCallbackHost) {
    let _ = upsert_trusted_user_identity_pin(
        &mut HostStoragePort::new(host),
        &TrustedUserIdentityPin {
            identity_trust_domain: ORIGIN.to_owned(),
            user_id: USER.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&[1_u8; 32]),
            signing_key_fingerprint: "a".repeat(64),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&[2_u8; 32]),
            encapsulation_key_fingerprint: "b".repeat(64),
            first_seen_at: NOW.to_owned(),
            provenance: IdentityPinProvenance::SelfPin,
        },
    )
    .unwrap();
}

fn ask_root(host: &NativeCallbackHost, org_id: &str) -> GetOrganizationRootResponse {
    get_organization_root_core(
        host,
        &GetOrganizationRootRequest {
            identity_trust_domain: ORIGIN.to_owned(),
            organization_id: org_id.to_owned(),
            owner_user_id: Some(USER.to_owned()),
            ..Default::default()
        },
    )
    .unwrap()
}

#[test]
fn a_sign_in_names_no_root_before_it_is_verified_and_then_only_that_one() {
    let (host, mut state) = setup_sync(false);
    pin_user(&host);
    let first = sign_in(&host, &mut state, ROOT);
    assert!(first["rootContainerId"].is_null(), "{first}");
    assert_eq!(bound_root(&state), Some(ROOT), "kept for verification");
    let lanes = format!("{:?}", state.sync.as_ref().unwrap().engine.scheduler());
    assert!(
        lanes.contains("LocalIntents"),
        "nothing would verify it: {lanes}"
    );

    verify_root_of(&host, ORG, ROOT);
    let later = sign_in(&host, &mut state, SHARED);
    assert_eq!(later["rootContainerId"], ROOT);
    assert_eq!(bound_root(&state), Some(ROOT));
    let incidents = list_security_incidents(&mut HostStoragePort::new(&host), 10).unwrap();
    let refused: Vec<_> = incidents
        .iter()
        .filter(|incident| incident.operation == "session.root.acknowledge")
        .collect();
    assert_eq!(refused.len(), 1);
    assert_eq!(refused[0].object_id.as_deref(), Some(SHARED));
}

#[test]
fn a_page_without_a_session_gets_only_the_personal_root() {
    let (host, _state) = setup_sync(false);
    pin_user(&host);
    let without_session = |organization_id: &str, root_id: &str| {
        verify_root_of(&host, organization_id, root_id);
        let row = remote_root_row(root_id, organization_id);
        upsert_container(&mut HostStoragePort::new(&host), &row).unwrap();
        ask_root(&host, "").local_root_container_id
    };
    // A device that the server has never shown the personal root.
    assert_eq!(without_session(CLUB, SHARED), None, "it may be shared");
    assert_eq!(without_session(ORG, ROOT).as_deref(), Some(ROOT));
    // Its replacement, before the old one is cleared.
    assert_eq!(without_session(NEW_ORG, NEW_ROOT), None);
}

/// Another organization that the user founded. Its id is random.
const CLUB: &str = "22222222-2222-4222-8222-222222222222";
/// What replaces `ORG` after a purge: its id is derived from `NEW_ROOT`.
const NEW_ORG: &str = "7fa328ff-0ec2-40e0-8484-c165ff3fe660";
const NEW_ROOT: &str = "55555555-5555-4555-8555-555555555555";

#[test]
fn a_replaced_organization_takes_its_root_with_it() {
    let (host, mut state) = setup_sync(true);
    pin_user(&host);
    enroll_test_device(&host, USER, &[0x42_u8; 32]);
    verify_root_of(&host, ORG, ROOT);
    state.sync.as_mut().unwrap().session_root_binding =
        Some((USER.to_owned(), ORG.to_owned(), ROOT.to_owned()));
    // The new organization was created, and its root signed, before the reset.
    verify_root_of(&host, NEW_ORG, NEW_ROOT);
    pin_founder(&host, NEW_ORG, USER);

    let _ = crate::test_host::clear_remote_sync_state_proto(
        &host,
        &mut state,
        ORG,
        Some(NOW),
        Some(RemoteSyncStateReplacement {
            organization_id: NEW_ORG.to_owned(),
            root_container_id: NEW_ROOT.to_owned(),
            user_id: USER.to_owned(),
            identity_trust_domain: None,
        }),
    )
    .unwrap();
    assert_eq!(bound_root(&state), None);
    assert_eq!(ask_root(&host, ORG).root_container_id, None);
    assert_eq!(
        ask_root(&host, NEW_ORG).root_container_id.as_deref(),
        Some(NEW_ROOT)
    );
}

pub(crate) const SHARED: &str = "77777777-7777-4777-8777-777777777777";
pub(crate) const BOBS_ORG: &str = "org-founded-by-bob";

/// Bob founded `BOBS_ORG`; the user is signed in to `declared`.
pub(crate) fn engine_that_lists_bobs_root(
    declared: &str,
) -> (NativeCallbackHost, WasmEngineState, LiveActor) {
    let (host, state, member, founder) = engine_without_own_pin(declared);
    pin_identity(&host, &member, IdentityPinProvenance::SelfPin);
    (host, state, founder)
}

pub(crate) fn engine_without_own_pin(
    declared: &str,
) -> (NativeCallbackHost, WasmEngineState, LiveActor, LiveActor) {
    let (host, mut state, _) = setup_authed_engine(false);
    let member = LiveActor::new(7, declared, USER_ID, DEV_ID);
    let founder = LiveActor::new(91, BOBS_ORG, "user-bob", "device-bob");
    install_credentials_with_extra_signer(&host, &mut state, &member, &founder);
    acknowledge_open_ws(&host, &mut state);
    know_founder(&host, BOBS_ORG, "user-bob");
    upsert_container(
        &mut HostStoragePort::new(&host),
        &remote_root_row(SHARED, BOBS_ORG),
    )
    .unwrap();
    (host, state, member, founder)
}

fn root_of_bobs_org(host: &NativeCallbackHost, owner: Option<&str>) -> Option<String> {
    ask_root_for(host, BOBS_ORG, owner).root_container_id
}

#[test]
fn the_root_of_an_organization_founded_by_somebody_else_is_verified_and_kept() {
    let (host, mut state, founder) = engine_that_lists_bobs_root(BOBS_ORG);
    let batch = root_batch(&host, BOBS_ORG, SHARED, &founder);
    // A sign-in that names it as the user's own root does not spoil it.
    name_root(&mut state, SHARED);
    let next = replay_answer(&host, &mut state, 200, &batch);
    assert_eq!(
        root_of_bobs_org(&host, None),
        None,
        "refused as the user's own"
    );
    let _ = answer_projection(&host, &mut state, &next, 200, &batch);

    assert_eq!(root_of_bobs_org(&host, None).as_deref(), Some(SHARED));
    let own = root_of_bobs_org(&host, Some(USER_ID));
    assert_eq!(own, None, "it is not the user's own");

    let later = verified_root(BOBS_ORG, "later", "user-bob");
    upsert_verified_session_root(&mut HostStoragePort::new(&host), &later).unwrap();
    let kept = root_of_bobs_org(&host, None);
    assert_eq!(kept.as_deref(), Some(SHARED), "the first is kept");
}

#[test]
fn a_listed_root_is_verified_before_the_user_switches_to_it() {
    let (host, mut state, founder) = engine_that_lists_bobs_root(LIVE_ORG);
    let batch = root_batch(&host, BOBS_ORG, SHARED, &founder);
    let _ = replay_answer(&host, &mut state, 200, &batch);
    assert_eq!(root_of_bobs_org(&host, None).as_deref(), Some(SHARED));
}

/// Ends the request in `step` without an answer, as a dead connection does.
fn lose_connection(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    step: &Value,
) -> SyncStatus {
    let (request_id, _, _, _) = find_http_effect(step).unwrap();
    test_host::sync_deliver_http_error_proto(host, state, request_id, "Failed to fetch")
}

/// Whether Bob's root is asked for without any time passing. A reconnect has
/// other requests to make too, and all of them fail here.
fn checks_bobs_root(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mut step: SyncStatus,
) -> bool {
    for _ in 0..10 {
        if step.effects.iter().any(|e| match &e.effect {
            Some(Effect::SendHttp(h)) => test_host::decode_send_http_body(h)
                .to_string()
                .contains(SHARED),
            _ => false,
        }) {
            return true;
        }
        step = match test_host::find_send_http_effect(&step) {
            Some(h) => test_host::deliver_http_json_proto(
                host,
                state,
                h.request_id,
                503,
                &json!({ "error": "later" }),
            ),
            None => test_host::sync_step_proto(host, state),
        };
    }
    false
}

fn switch_to_bobs_org(host: &NativeCallbackHost, state: &mut WasmEngineState, founder: &LiveActor) {
    let member = LiveActor::new(7, BOBS_ORG, USER_ID, DEV_ID);
    install_credentials_with_extra_signer(host, state, &member, founder);
}

#[test]
fn a_root_out_of_reach_in_the_background_waits_for_a_switch() {
    for status in [403, 404] {
        let (host, mut state, founder) = engine_that_lists_bobs_root(LIVE_ORG);
        let _ = replay_answer(&host, &mut state, 200, &refused_batch(SHARED, status));
        host.advance_ms(600_000);
        assert_eq!(selected_root(&host, &state), None, "{status}");

        switch_to_bobs_org(&host, &mut state, &founder);
        let again = Some((SHARED.to_owned(), false));
        assert_eq!(selected_root(&host, &state), again, "{status}");
    }
}

/// Nobody has to sign in, restart or switch after a fault has ended.
#[test]
fn a_check_without_a_verdict_is_repeated_by_itself() {
    let faults = [
        Some((403, json!({ "error": "not for this session" }))),
        Some((200, refused_batch(SHARED, 409))),
        Some((500, json!({ "error": "fault" }))),
        Some((429, json!({ "error": "slow down" }))),
        Some((200, json!({}))),
        None,
    ];
    for fault in faults {
        let (host, mut state, founder) = engine_that_lists_bobs_root(LIVE_ORG);
        let batch = root_batch(&host, BOBS_ORG, SHARED, &founder);
        let mut step = replay_step(&host, &mut state);
        // Ten minutes without a usable answer.
        for _ in 0..10 {
            if let Some((status, body)) = &fault {
                let failed = answer_projection(&host, &mut state, &step, *status, body);
                assert_eq!(failed["lastLaneErrors"], json!({}), "{fault:?}");
            } else {
                let failed = lose_connection(&host, &mut state, &step);
                assert!(failed.last_lane_errors.is_empty(), "{fault:?}");
            }
            let early = call_ok(&host, &mut state, "syncStep", &json!({}));
            assert_eq!(find_http_effect(&early), None, "{fault:?}: it waits");
            host.advance_ms(60_000);
            step = call_ok(&host, &mut state, "syncStep", &json!({}));
        }
        let _ = answer_projection(&host, &mut state, &step, 200, &batch);
        assert_eq!(root_of_bobs_org(&host, None).as_deref(), Some(SHARED));
    }
}

#[test]
fn a_reconnect_or_a_switch_repeats_a_lost_check_at_once() {
    for reconnects in [true, false] {
        let (host, mut state, founder) = engine_that_lists_bobs_root(LIVE_ORG);
        let step = replay_step(&host, &mut state);
        let _ = lose_connection(&host, &mut state, &step);
        assert_eq!(selected_root(&host, &state), None);
        if reconnects {
            let _ = test_host::sync_set_online_proto(&host, &mut state, false);
            let back = test_host::sync_set_online_proto(&host, &mut state, true);
            assert!(checks_bobs_root(&host, &mut state, back));
        } else {
            switch_to_bobs_org(&host, &mut state, &founder);
            let again = Some((SHARED.to_owned(), false));
            assert_eq!(selected_root(&host, &state), again);
        }
    }
}

/// A check in the background shares its lane with the uploads and other checks.
#[test]
fn a_lost_check_does_not_hold_up_the_rest_of_its_lane() {
    let (host, mut state, founder) = engine_that_lists_bobs_root(LIVE_ORG);
    let other = "40000000-0000-4000-8000-000000000199";
    let row = remote_root_row(other, "org-that-comes-later");
    know_founder(&host, "org-that-comes-later", "user-bob");
    upsert_container(&mut HostStoragePort::new(&host), &row).unwrap();
    let batch = root_batch(&host, "org-that-comes-later", other, &founder);
    let step = replay_step(&host, &mut state);
    let next = lose_connection(&host, &mut state, &step);
    let req_id = test_host::find_send_http_effect(&next).unwrap().request_id;
    let _ = test_host::deliver_http_json_proto(&host, &mut state, req_id, 200, &batch);
    let known = ask_root_for(&host, "org-that-comes-later", None).root_container_id;
    assert_eq!(known.as_deref(), Some(other));
}

fn known_as_own(host: &NativeCallbackHost) -> Option<String> {
    ask_root_for(host, LIVE_ORG, Some(USER_ID)).root_container_id
}

/// Only so many verified manifests are kept, so the first one goes some day.
#[test]
fn a_root_known_from_its_history_stays_known_without_it() {
    for signs_in in [true, false] {
        let (host, mut state) = sync_with_root_history(LIVE_ORG, LIVE_ROOT, USER_ID);
        if signs_in {
            name_root(&mut state, LIVE_ROOT);
        }
        assert_eq!(selected_root(&host, &state), None, "no request is needed");
        HostStoragePort::new(&host)
            .exec(&SqlQuery {
                sql: r#"DELETE FROM "verified_access_manifest_bundles""#.to_owned(),
                bindings: vec![],
            })
            .unwrap();
        assert_eq!(
            known_as_own(&host).as_deref(),
            Some(LIVE_ROOT),
            "{signs_in}"
        );
    }

    // A folder that the list names is recorded only after it was verified.
    let (host, mut state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    name_root(&mut state, LIVE_ROOT);
    let row = remote_root_row(LIVE_ROOT, LIVE_ORG);
    upsert_container(&mut HostStoragePort::new(&host), &row).unwrap();
    let to_verify = Some((LIVE_ROOT.to_owned(), true));
    assert_eq!(selected_root(&host, &state), to_verify);
    assert_eq!(selected_root(&host, &state), to_verify, "nothing was kept");
    assert_eq!(ask_root_for(&host, LIVE_ORG, None).root_container_id, None);
}

#[test]
fn each_listed_root_costs_one_request_and_is_known_after_a_restart() {
    for count in [1, 5, 20] {
        let (host, mut state, _) = setup_authed_engine(false);
        let member = LiveActor::new(7, LIVE_ORG, USER_ID, DEV_ID);
        let founder = LiveActor::new(91, BOBS_ORG, "user-bob", "device-bob");
        install_credentials_with_extra_signer(&host, &mut state, &member, &founder);
        pin_identity(&host, &member, IdentityPinProvenance::SelfPin);
        let roots: Vec<(String, String, Value)> = (0..count)
            .map(|index| {
                let organization = format!("org-{index:02}");
                let root = format!("40000000-0000-4000-8000-0000000001{index:02}");
                know_founder(&host, &organization, "user-bob");
                let row = remote_root_row(&root, &organization);
                upsert_container(&mut HostStoragePort::new(&host), &row).unwrap();
                let batch = root_batch(&host, &organization, &root, &founder);
                (organization, root, batch)
            })
            .collect();

        let mut requests = 0;
        let mut step = replay_step(&host, &mut state);
        while let Some((_, _, _, asked)) = find_http_effect(&step) {
            let asked = asked.to_string();
            let known = roots.iter().find(|(_, root, _)| asked.contains(root));
            step = answer_projection(&host, &mut state, &step, 200, &known.unwrap().2);
            requests += 1;
            assert!(requests <= count, "a root was asked for again");
        }
        assert_eq!(requests, count);
        assert_eq!(find_http_effect(&replay_step(&host, &mut state)), None);

        // The next start asks for nothing, and needs no connection to know them.
        let mut restarted = start_authed_engine(&host, &member, false);
        install_credentials_with_extra_signer(&host, &mut restarted, &member, &founder);
        assert_eq!(selected_root(&host, &restarted), None);
        for (organization, root, _) in &roots {
            let known = ask_root_for(&host, organization, None).root_container_id;
            assert_eq!(known.as_ref(), Some(root));
        }
    }
}

#[path = "tests_restored_backup.rs"]
pub(crate) mod restored_backup;
