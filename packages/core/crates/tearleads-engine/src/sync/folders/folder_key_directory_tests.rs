//! The organization's directory names a newer key of somebody than a folder does. The server
//! signs none of that, so it is a reason to read their devices again, and never a key.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::rc::Rc;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;

use crate::admin::http::AdminHttpClient;
use crate::admin::org_read_model::reconcile_organization_read_model;
use crate::admin::tests::admin_org_read_model_tests::{ORG_ID, USER_ID, read_model_snapshot_page};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::ContainerShareRecipient;
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{
    opened, read_on_the_page, target_of,
};
use crate::sync::tests::sync_container_query_helpers::{share_container_at, share_container_to};
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client,
};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, device_chain_fixture_for, pin_fixture_root_identity,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng};

use super::super::server_fixture::Sent;
use super::{EVERY_WRITE, NOW, REKEY_SUB, SUB, Server, Shared, Write};

const ORIGIN: &str = "https://api.tearleads.test";

/// Erin has a real history of devices, and has removed one since this device read it.
pub(super) fn erin() -> DeviceChainFixture {
    device_chain_fixture_for("55555555-5555-4555-8555-555555555555", 0x30)
}

/// `SUB` is shared with Erin, for the key that she had before the removal.
fn shared_with(erin: &DeviceChainFixture) -> Shared {
    let mut shared = Shared::by_nobody();
    shared.share_sub(&target_of(erin), "read");
    shared
}

/// Alice's lane, which has asked Erin for her devices before the removal.
fn lane_that_asked(shared: &mut Shared, erin: &DeviceChainFixture) -> DefaultSyncLaneExecutor {
    let exec = shared.unaware_lane_for(&shared.case.world.alice);
    let mut exec = having_met(shared, erin, exec);
    exec.has_asked("org-1", [erin.user_id]);
    exec
}

/// The lane `exec`, which has read Erin's devices from before the removal some time ago.
pub(super) fn having_met(
    shared: &mut Shared,
    erin: &DeviceChainFixture,
    mut exec: DefaultSyncLaneExecutor,
) -> DefaultSyncLaneExecutor {
    let db = &mut shared.case.world.db;
    pin_fixture_root_identity(db, erin);
    let earlier = read_on_the_page(erin, false, db);
    exec.register_synced_user_chain(&erin.root_sign_pk, &earlier)
        .unwrap();
    exec
}

/// Has the device read the organization's directory, which has Alice and these people, and
/// names these key epochs.
pub(super) fn read_the_directory(shared: &mut Shared, named: &[(&str, Option<u64>)]) {
    let page = read_model_snapshot_page("cur-1", None).to_string();
    let page = page.replace(ORG_ID, "org-1").replace(USER_ID, "alice");
    let mut page: Value = serde_json::from_str(&page).unwrap();
    let users = page["lanes"]["directory"]["users"].as_array_mut().unwrap();
    for (user_id, key_epoch) in named {
        if *user_id != "alice" {
            let mut entry = users[0].clone();
            entry["userId"] = json!(user_id);
            entry["isSelf"] = json!(false);
            entry["isPersonalOrganizationOwner"] = json!(false);
            users.push(entry);
        }
        if let Some(key_epoch) = key_epoch {
            let entry = users.iter_mut().find(|it| it["userId"] == *user_id);
            entry.unwrap()["userKeyEpoch"] = json!(key_epoch);
        }
    }
    // Like the server, it leaves out what has not changed since the cursor.
    let mut unchanged = page.clone();
    unchanged["mode"] = json!("delta");
    unchanged["lanes"] = json!({});
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        let since_cursor = request.url.contains("cursor=cur-1");
        json_resp(200, if since_cursor { &unchanged } else { &page })
    });
    let clock = FixedClock(2_000);
    let mut client = AdminHttpClient::from_sync_client(authed_mock_client(&mut http, &clock));
    let db = &mut shared.case.world.db;
    let _ = reconcile_organization_read_model(db, &mut client, "org-1", "alice", NOW).unwrap();
}

/// `SUB` is shared with Erin, whom Alice has asked, and the directory names this key epoch.
fn naming(erin: &DeviceChainFixture, key_epoch: u64) -> (Shared, DefaultSyncLaneExecutor) {
    let mut shared = shared_with(erin);
    let lane = lane_that_asked(&mut shared, erin);
    read_the_directory(&mut shared, &[(erin.user_id, Some(key_epoch))]);
    (shared, lane)
}

/// Writes in `SUB`, as often as `times` says, to a server that `ready` prepares. Whatever is
/// wrong with somebody's keys, the server gets it. Returns a label for the case too.
fn write_to(
    shared: &mut Shared,
    lane: DefaultSyncLaneExecutor,
    (write, times): (Write, usize),
    ready: impl FnOnce(Server) -> Server,
) -> (Sent, String) {
    let document = shared.case.document_in(&shared.sub);
    let server = ready(shared.server(&document));
    let sent = shared.write(lane, &server, write, times);
    let label = format!("{write:?}: {:?}", sent.steps());
    sent.assert_written(write, &label);
    if write == Write::Edit {
        assert_eq!(sent.edits(), vec![1; times], "{label}");
    }
    (sent, label)
}

/// Writes the same way for Erin, whose key epoch the directory names.
fn write_named(
    (erin, key_epoch): (&DeviceChainFixture, u64),
    writes: (Write, usize),
    ready: impl FnOnce(Server) -> Server,
) -> (Shared, Sent, String) {
    let (mut shared, lane) = naming(erin, key_epoch);
    let (sent, label) = write_to(&mut shared, lane, writes, ready);
    (shared, sent, label)
}

/// How often somebody's devices were asked for, and how often `SUB` got a new key.
pub(super) fn assert_asked(sent: &Sent, label: &str, (reads, rekeys): (usize, usize)) {
    let steps = sent.steps();
    let of_devices = steps.iter().filter(|it| it.contains("/auth/"));
    assert_eq!(of_devices.count(), reads, "{label}");
    assert_eq!(sent.rekeys(), vec![REKEY_SUB; rekeys], "{label}");
}

/// How many folder keys in `sent` her earlier key opens, and how many her newer one.
pub(super) fn opened_by(person: &DeviceChainFixture, sent: &Sent) -> [usize; 2] {
    [&person.ep1_secret, &person.ep2_secret].map(|secret| opened(&sent.requests, secret))
}

#[test]
fn a_newer_key_in_the_directory_is_read_before_something_is_written() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        let newer = |server: Server| server.introducing_with_a_newer_key(&erin);
        let (_, sent, label) = write_named((&erin, 2), (write, 2), newer);
        // Once for both writes, and the folder has its new key before the first one.
        assert_asked(&sent, &label, (1, 1));
        assert_eq!(opened_by(&erin, &sent), [0, 1], "{label}");
    }
}

/// The directory claims a key that Erin's own devices do not show. That costs one request.
#[test]
fn a_false_number_in_the_directory_gives_no_key_and_is_followed_once() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        let same = |server: Server| server.introducing(&erin);
        let (_, sent, label) = write_named((&erin, 9), (write, 3), same);
        assert_asked(&sent, &label, (1, 0));
    }
}

/// The directory names the key that the folder names too, or none, or was never read. What it
/// names for Alice herself is no news for her own device.
#[test]
fn a_directory_without_news_costs_no_request() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        for (directory, hers) in [
            (None, None),
            (Some(None), None),
            (Some(Some(1)), None),
            (Some(Some(1)), Some(9)),
        ] {
            let mut shared = shared_with(&erin);
            let lane = lane_that_asked(&mut shared, &erin);
            if let Some(key_epoch) = directory {
                read_the_directory(&mut shared, &[(erin.user_id, key_epoch), ("alice", hers)]);
            }
            let same = |server: Server| server.introducing(&erin);
            let (sent, label) = write_to(&mut shared, lane, (write, 1), same);
            let label = format!("{directory:?}, {hers:?}, {label}");
            assert_asked(&sent, &label, (0, 0));
        }
    }
}

/// The page has read Erin's devices since the lane has asked for them.
#[test]
fn a_key_that_this_device_has_verified_is_not_asked_for() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        let (mut shared, mut lane) = naming(&erin, 2);
        let newest = read_on_the_page(&erin, true, &mut shared.case.world.db);
        lane.register_synced_user_chain(&erin.root_sign_pk, &newest)
            .unwrap();
        let newer = |server: Server| server.introducing_with_a_newer_key(&erin);
        let (sent, label) = write_to(&mut shared, lane, (write, 1), newer);
        assert_asked(&sent, &label, (0, 1));
        assert_eq!(opened_by(&erin, &sent), [0, 1], "{label}");
    }
}

/// The server names a newer key and then says that there is no such user. Nobody has to wait
/// for an answer to that, and it is recorded: this device has verified Erin's devices before.
#[test]
fn devices_that_are_taken_back_do_not_stop_the_write_and_are_recorded() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        let nobody = Server::knowing_nobody;
        let (mut shared, sent, label) = write_named((&erin, 2), (write, 1), nobody);
        assert_asked(&sent, &label, (1, 0));
        let incidents = list_security_incidents(&mut shared.case.world.db, 10).unwrap();
        let codes: Vec<_> = incidents.iter().map(|it| it.code.as_str()).collect();
        assert_eq!(codes, ["rollback"], "{label}");
    }
}

#[test]
fn devices_that_cannot_be_read_do_not_stop_the_write() {
    let erin = Rc::new(erin());
    for status in [503, 429, 422] {
        for write in EVERY_WRITE {
            let failing = |server: Server| server.failing_for_others(status);
            let (_, sent, label) = write_named((&erin, 2), (write, 3), failing);
            assert_asked(&sent, &format!("{status}, {label}"), (1, 0));
        }
    }
}

/// The folder gets a new key for one of two people if the devices of the other cannot be read.
#[test]
fn somebody_who_cannot_be_read_hides_nobody_else() {
    let frank = device_chain_fixture_for("66666666-6666-4666-8666-666666666666", 0x50);
    let people = [Rc::new(erin()), Rc::new(frank)];
    for known in &people {
        for write in EVERY_WRITE {
            let mut shared = Shared::by_nobody();
            let mut lane = shared.unaware_lane_for(&shared.case.world.alice);
            for person in &people {
                shared.share_sub(&target_of(person), "read");
                lane = having_met(&mut shared, person, lane);
                lane.has_asked("org-1", [person.user_id]);
            }
            let named = people.each_ref().map(|person| (person.user_id, Some(2)));
            read_the_directory(&mut shared, &named);
            let newer = |server: Server| {
                let server = server.introducing_with_a_newer_key(known);
                server.failing_for_others(422)
            };
            let (sent, label) = write_to(&mut shared, lane, (write, 1), newer);
            let label = format!("{}, {label}", known.user_id);
            assert_asked(&sent, &label, (2, 1));
            // The two have the same keys here: one keeps the old one, and one gets the new one.
            assert_eq!(opened_by(known, &sent), [1, 1], "{label}");
            let rekey = sent.bodies(REKEY_SUB)[0].to_string();
            assert!(rekey.contains(&known.hash2), "{label}");
        }
    }
}

/// This device has never met Erin. The server may introduce somebody else with her ID.
#[test]
fn a_stranger_is_compared_with_the_devices_that_the_folder_names() {
    let erin = Rc::new(erin());
    let impostor = Rc::new(device_chain_fixture_for(erin.user_id, 0x50));
    for shown in [&erin, &impostor] {
        let is_erin = Rc::ptr_eq(shown, &erin);
        for write in EVERY_WRITE {
            let mut shared = shared_with(&erin);
            let lane = shared.unaware_lane_for(&shared.case.world.alice);
            read_the_directory(&mut shared, &[(erin.user_id, Some(2))]);
            let newer = |server: Server| server.introducing_with_a_newer_key(shown);
            let (sent, label) = write_to(&mut shared, lane, (write, 1), newer);
            let label = format!("{is_erin}, {label}");
            // Who she is, and which devices she has.
            assert_asked(&sent, &label, (2, usize::from(is_erin)));
            let org_id = shared.case.world.alice.author.organization_id.clone();
            let db = &mut shared.case.world.db;
            let pin =
                get_effective_user_identity_pin(db, ORIGIN, Some(&org_id), erin.user_id).unwrap();
            assert_eq!(pin.is_some(), is_erin, "{label}");
            let incidents = list_security_incidents(db, 10).unwrap();
            assert_eq!(incidents.len(), usize::from(!is_erin), "{label}");
        }
    }
}

/// Erin is in `ROOT`, and Bob may write in `SUB` only. He could not give `ROOT` a key.
#[test]
fn a_writer_who_may_not_change_the_folder_reads_nobody() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        let mut shared = Shared::by_nobody();
        let (alice, bob) = (&shared.case.world.alice, &shared.case.world.bob);
        let recipient = ContainerShareRecipient::User {
            target: &target_of(&erin),
            access_level: "read",
        };
        let rng = &mut SplitMixRng(0xE1);
        shared.root = share_container_to(rng, &shared.root, alice, &recipient, NOW).0;
        let sub = folder_in(&mut TestRng(95), &shared.root, SUB, alice);
        shared.sub = share_container_at(rng, &sub, alice, bob, "write", NOW).0;
        let lane = shared.unaware_lane_for(bob);
        let lane = having_met(&mut shared, &erin, lane);
        read_the_directory(&mut shared, &[(erin.user_id, Some(2))]);
        let newer = |server: Server| server.introducing_with_a_newer_key(&erin);
        let (sent, label) = write_to(&mut shared, lane, (write, 1), newer);
        assert_asked(&sent, &label, (0, 0));
    }
}
