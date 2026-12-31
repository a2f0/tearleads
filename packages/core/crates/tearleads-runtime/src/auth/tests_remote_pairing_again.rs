//! Pairing an install that had a device before. Its record may still name that one, since
//! nobody told it of the removal.

use tearleads_client::repos::device_enrollments::{
    UserDeviceEnrollment, save_user_device_enrollment,
};

use super::*;
use crate::auth::tests_remote_pairing_recovery::{
    CLAIM_TOKEN, PairingApprovalSpec, approve_pairing, pair_device,
};

/// What the API answers to a key that belongs to no active device.
fn unknown_key() -> (u16, Value) {
    (404, json!({ "error": "Unknown fingerprint" }))
}

fn approval(keys: &RootKeys) -> PairingApprovalSpec<'_> {
    PairingApprovalSpec {
        keys,
        label: "Laptop",
        use_root_actor: false,
    }
}

/// A laptop and a phone of the same user.
fn laptop_and_phone(server: &mut MockAuthServer, keys: &RootKeys) -> (Install, Install) {
    let laptop = Install::from(enroll_root(server, keys));
    (laptop, Install::from(enroll_root(server, keys)))
}

impl Install {
    /// Asks to be paired, as the page of the user's account.
    fn start_pairing(&mut self, server: &mut MockAuthServer, any_account: bool) -> Value {
        let mut req = crate::test_host::auth_op_req(
            tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::StartDevicePairing,
        );
        req.claim_token = Some(CLAIM_TOKEN.to_owned());
        if !any_account {
            req.user_id = Some(TEST_USER_ID.to_owned());
        }
        let started = crate::test_host::remote_auth_proto(&self.host, &mut self.state, &req);
        let done = crate::auth::tests_remote_pairing_fixtures::drive_workflow_proto(
            &self.host,
            &mut self.state,
            server,
            started,
        );
        crate::test_host::proto_status_to_test_json(&done)["lastWorkflowResult"].clone()
    }
}

/// The laptop has not heard of its removal, so its record still has the old keys.
#[test]
fn an_install_that_was_removed_unheard_is_paired_again() {
    let (mut server, keys) = setup();
    let (mut laptop, mut phone) = laptop_and_phone(&mut server, &keys);
    let old = enrollment(&laptop.host);
    let (_, gone) = phone.ask(
        &mut server,
        &keys,
        Offer::Enrolled,
        "removeDevice",
        &old.device_id,
    );
    assert_eq!(gone["ok"], true, "{gone}");
    assert_eq!(enrollment(&laptop.host), old, "nobody told it");

    let spec = approval(&keys);
    let Install { host, state, .. } = &mut laptop;
    pair_device(
        host,
        state,
        &phone.host,
        &mut phone.state,
        &mut server,
        &spec,
    );
    let new = enrollment(&laptop.host);
    assert_ne!(new.device_id, old.device_id);
    assert_ne!(new.signing_private_key, old.signing_private_key);
    let mut listed = vec![enrollment(&phone.host).device_id, new.device_id];
    listed.sort();
    assert_eq!(active_chain_device_ids(&server), listed);
}

/// The record says that the device was removed, though the list has it. A recovery gives
/// up a device like that if the server takes it only later.
#[test]
fn a_device_that_this_install_gave_up_does_not_stand_in_the_way() {
    let (mut server, keys) = setup();
    let (mut laptop, mut phone) = laptop_and_phone(&mut server, &keys);
    let mut old = enrollment(&laptop.host);
    old.mark_removed("2026-12-04T12:00:00.000Z");
    let mut storage = HostStoragePort::new(&laptop.host);
    let _ = save_user_device_enrollment(&mut storage, &old, false).unwrap();
    let spec = approval(&keys);
    let Install { host, state, .. } = &mut laptop;
    pair_device(
        host,
        state,
        &phone.host,
        &mut phone.state,
        &mut server,
        &spec,
    );
    assert_ne!(enrollment(&laptop.host).device_id, old.device_id);
}

/// The app hands the pairing to the account's database, and can do so again if it did not
/// see how the first try ended.
#[test]
fn a_pairing_that_is_finished_twice_keeps_its_device() {
    let (mut server, keys) = setup();
    let mut phone = Install::from(enroll_root(&mut server, &keys));
    let mut laptop = Install::from(new_install(&mut server, false));
    let spec = approval(&keys);
    let Install { host, state, .. } = &mut laptop;
    let pairing_id = approve_pairing(
        (&*host, &mut *state),
        (&phone.host, &mut phone.state),
        &mut server,
        &spec,
    );
    let export_req = crate::test_host::auth_pairing_req(
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::ExportPairingSession,
        &pairing_id,
        Some(CLAIM_TOKEN),
    );
    let exported = crate::test_host::remote_auth_proto(host, state, &export_req);
    let workflow_id = crate::test_host::last_remote_workflow_result(&exported)
        .request_id
        .unwrap();
    let claimed_data =
        crate::test_host::take_remote_data_proto(host, state, workflow_id, CLAIM_TOKEN);
    let mut fin_req = crate::test_host::auth_pairing_req(
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::FinishDevicePairing,
        &pairing_id,
        Some(CLAIM_TOKEN),
    );
    fin_req.pairing_session_handoff_json =
        Some(serde_json::to_string(&claimed_data["pairingSessionHandoff"]).unwrap());
    let mut devices = Vec::new();
    for _ in 0..2 {
        let started = crate::test_host::remote_auth_proto(host, state, &fin_req);
        let done = crate::auth::tests_remote_pairing_fixtures::drive_workflow_proto(
            host,
            state,
            &mut server,
            started,
        );
        assert!(
            crate::test_host::last_remote_workflow_result(&done).ok,
            "{done:?}"
        );
        devices.push(enrollment(host));
    }
    assert_eq!(devices[0].status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(devices[0].device_id, devices[1].device_id);
    assert!(active_chain_device_ids(&server).contains(&devices[1].device_id));
}

/// Has the phone approve a pairing of the laptop, which still has its device, and asks to
/// finish it. Returns the first answer, and what the laptop had before.
fn finish_with_a_device_in_use(
    server: &mut MockAuthServer,
    keys: &RootKeys,
) -> (Install, Value, UserDeviceEnrollment) {
    let (mut laptop, mut phone) = laptop_and_phone(server, keys);
    let before = enrollment(&laptop.host);
    let spec = approval(keys);
    let Install { host, state, .. } = &mut laptop;
    let pairing_id = approve_pairing(
        (&*host, &mut *state),
        (&phone.host, &mut phone.state),
        server,
        &spec,
    );
    assert_eq!(
        active_chain_device_ids(server).len(),
        3,
        "it is on the list"
    );
    let fin_req = crate::test_host::auth_pairing_req(
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::FinishDevicePairing,
        &pairing_id,
        Some(CLAIM_TOKEN),
    );
    let started = crate::test_host::proto_status_to_test_json(
        &crate::test_host::remote_auth_proto(host, state, &fin_req),
    );
    (laptop, started, before)
}

fn expect_kept(laptop: &Install, ended: &Value, before: &UserDeviceEnrollment) {
    let result = &ended["lastWorkflowResult"];
    assert_eq!(result["errorCode"], "device_still_registered", "{result}");
    assert_eq!(&enrollment(&laptop.host), before);
}

/// A device in use is not given up for a new one. The approval has added that one to the
/// list, so it takes itself out again. The server ends its session with that.
#[test]
fn a_device_that_is_still_listed_is_not_replaced_and_no_other_is_left_behind() {
    let (mut server, keys) = setup();
    let (mut laptop, started, before) = finish_with_a_device_in_use(&mut server, &keys);
    let Install { host, state, .. } = &mut laptop;
    let ended = drive_workflow(host, state, &mut server, started);
    expect_kept(&laptop, &ended, &before);
    let listed = active_chain_device_ids(&server);
    assert_eq!(listed.len(), 2, "the new one is gone");
    assert!(listed.contains(&before.device_id), "{listed:?}");
}

/// It stays on the list if the server refuses that, but nobody is signed in as it.
#[test]
fn a_refused_pairing_that_cannot_be_taken_back_ends_its_session() {
    let (mut server, keys) = setup();
    let (mut laptop, started, before) = finish_with_a_device_in_use(&mut server, &keys);
    let Install { host, state, .. } = &mut laptop;
    let (_, put) = advance_to_device_state_put(host, state, &mut server, started, false);
    let body = json!({ "code": FORBIDDEN.1, "error": "refused" });
    let refused = deliver_json(host, state, put.id, FORBIDDEN.0, &body);
    // The sign-in as the new device has ended the session from before.
    let ended_before = server.logouts;
    let ended = drive_workflow(host, state, &mut server, refused);
    expect_kept(&laptop, &ended, &before);
    assert_eq!(server.logouts, ended_before + 1);
}

/// The server knows no key of a removed device, so the pairing cannot end in a refusal.
#[test]
fn a_pairing_starts_if_the_server_does_not_know_the_stored_device() {
    let (mut server, keys) = setup();
    let (mut laptop, _) = laptop_and_phone(&mut server, &keys);
    let before = enrollment(&laptop.host);
    server.challenge_answer = Some(unknown_key());
    let started = laptop.start_pairing(&mut server, false);
    assert!(started["data"]["pairingId"].is_string(), "{started}");
    assert_eq!((server.challenges, server.pairing_seq), (1, 1));
    // The answer is not signed, so it proves no removal.
    assert_eq!(enrollment(&laptop.host), before);
}

/// An approval would add a device that this install then refuses.
#[test]
fn a_pairing_does_not_start_for_a_device_that_may_still_be_registered() {
    let answers = [
        None,
        Some((503, json!({ "error": "down" }))),
        // A proxy's answer, or that of another route.
        Some((404, json!({ "error": "Not Found" }))),
    ];
    for answer in answers {
        let (mut server, keys) = setup();
        let (mut laptop, _) = laptop_and_phone(&mut server, &keys);
        let is_known = answer.is_none();
        server.challenge_answer = answer;
        let refused = laptop.start_pairing(&mut server, false);
        assert_eq!(refused["ok"], false, "{refused}");
        let says_so = refused["errorCode"] == "device_still_registered";
        assert_eq!(says_so, is_known, "{refused}");
        assert_eq!(server.pairing_seq, 0, "nothing waits for an approval");
    }
}

/// It may belong to another account, which has no say about this device.
#[test]
fn a_pairing_with_any_account_and_one_without_a_device_ask_nothing() {
    let (mut server, keys) = setup();
    let (mut laptop, _) = laptop_and_phone(&mut server, &keys);
    let mut removed = Install::from(removed_install(&mut server, &keys));
    let mut new = Install::from(new_install(&mut server, false));
    for (install, any_account) in [
        (&mut laptop, true),
        (&mut removed, false),
        (&mut new, false),
    ] {
        let started = install.start_pairing(&mut server, any_account);
        assert!(started["data"]["pairingId"].is_string(), "{started}");
    }
    assert_eq!(server.challenges, 0);
}
