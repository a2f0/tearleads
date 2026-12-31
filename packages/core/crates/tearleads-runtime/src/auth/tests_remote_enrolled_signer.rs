//! Workflows that the page asks this install's enrolled device to sign. The page
//! sends no key, and the workflow never runs with one that is out of date.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::auth::device_enrollment::decode_enrollment_keys;
use tearleads_engine::sync::hex_lower;

use crate::auth::commands_enrolled_signer::add_enrolled_user_keys;
use crate::auth::tests_remote_auth_ops::first_http;
use crate::auth::tests_remote_org_removed_device::go_live;
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, drive_workflow, enroll_root,
};
use crate::host_bridge::HostStoragePort;
use crate::org::groups::tests_remote_org_groups::{ORG_ID, known_organization};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync_fixtures::find_http_effect;
use crate::test_host::{NativeCallbackHost, list_security_incidents_proto};

const ORIGIN: &str = "https://api.tearleads.test";
const NOW_ISO: &str = "2026-06-01T00:00:00.000Z";

struct Install {
    host: NativeCallbackHost,
    state: WasmEngineState,
}

impl Install {
    fn enroll(server: &mut MockAuthServer, keys: &RootKeys) -> Self {
        let (host, state) = enroll_root(server, keys);
        // The first install knows the organization that it is going to leave.
        if server.organization_policy.is_none() {
            server.organization_policy = Some(known_organization(&host, ORIGIN));
        }
        Self { host, state }
    }

    fn row(&self) -> UserDeviceEnrollment {
        get_user_device_enrollment(&mut HostStoragePort::new(&self.host), ORIGIN, TEST_USER_ID)
            .unwrap()
            .unwrap()
    }

    /// Moves the checkpoint to the server's head, and leaves the row behind it.
    fn see_head(&self, server: &MockAuthServer, keys: &RootKeys) {
        let head = server.head.as_ref().unwrap();
        let fingerprint =
            |key: &str| hex_lower(&sha256_bytes(&decode_canonical_base64(key).unwrap()));
        let _ = advance_user_device_chain_checkpoint(
            &mut HostStoragePort::new(&self.host),
            &UserDeviceChainCheckpoint {
                identity_trust_domain: ORIGIN.to_owned(),
                user_id: TEST_USER_ID.to_owned(),
                root_signing_key_fingerprint: fingerprint(&keys.verify),
                root_recovery_key_fingerprint: fingerprint(&keys.encap),
                version: head["version"].as_i64().unwrap(),
                state_hash: head["stateHash"].as_str().unwrap().to_owned(),
                updated_at: NOW_ISO.to_owned(),
            },
        )
        .unwrap();
    }

    /// Removes another device of the user.
    fn remove(&mut self, server: &mut MockAuthServer, keys: &RootKeys, device_id: &str) {
        let req =
            keys.remove_device_req(device_id, None, crate::test_host::enrolled_device_actor());
        let started = crate::test_host::remote_auth_proto(&self.host, &mut self.state, &req);
        let removed = crate::auth::tests_remote_pairing_fixtures::drive_workflow_proto(
            &self.host,
            &mut self.state,
            server,
            started,
        );
        assert!(
            crate::test_host::last_remote_workflow_result(&removed).ok,
            "{removed:?}"
        );
    }

    /// Asks the enrolled device to sign a request to leave an organization.
    fn ask_to_leave(&mut self) -> Value {
        let mut req = crate::test_host::org_op_req(
            tearleads_proto::engine::v1::RemoteOrgWorkflowOperation::LeaveOrganization,
        );
        req.organization_id = Some(ORG_ID.to_owned());
        req.user_id = Some(TEST_USER_ID.to_owned());
        req.actor = Some(crate::test_host::enrolled_device_actor());
        req.now_iso = Some(NOW_ISO.to_owned());
        crate::test_host::proto_status_to_test_json(&crate::test_host::remote_org_proto(
            &self.host,
            &mut self.state,
            &req,
        ))
    }

    fn leave(&mut self, server: &mut MockAuthServer) -> Value {
        let started = self.ask_to_leave();
        drive_workflow(&self.host, &mut self.state, server, started)["lastWorkflowResult"].clone()
    }

    fn incidents(&mut self) -> usize {
        list_security_incidents_proto(&self.host, &mut self.state).len()
    }
}

fn name_at_head(server: &MockAuthServer, row: &UserDeviceEnrollment) -> String {
    let head = server.head.as_ref().unwrap();
    device_signer_name(&row.device_id, head["stateHash"].as_str().unwrap()).unwrap()
}

#[test]
fn the_enrolled_device_signs_at_the_newest_state_of_its_chain() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut phone = Install::enroll(&mut server, &keys);

    let current = phone.ask_to_leave();
    let (_, _, url, _) = first_http(&current);
    assert!(
        url.contains("/principals/organization/"),
        "a current row needs no list of the devices first: {url}"
    );
    let done = drive_workflow(&phone.host, &mut phone.state, &mut server, current);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");

    let _laptop = Install::enroll(&mut server, &keys);
    phone.see_head(&server, &keys);
    let result = phone.leave(&mut server);
    assert_eq!(result["ok"], true, "{result}");

    let row = phone.row();
    let fingerprint = hex_lower(&sha256_bytes(
        &decode_enrollment_keys(&row).unwrap().signing_public_key,
    ));
    let signed = &server.leave_requests[1];
    assert_eq!(signed["signerDeviceId"], name_at_head(&server, &row));
    assert_eq!(signed["signerKeyFingerprint"], fingerprint);
    assert_eq!(phone.incidents(), 0);
}

#[test]
fn a_removed_device_signs_nothing_and_stays_scrubbed() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut phone = Install::enroll(&mut server, &keys);
    let mut laptop = Install::enroll(&mut server, &keys);
    laptop.remove(&mut server, &keys, &phone.row().device_id);
    phone.see_head(&server, &keys);

    for _ in 0..2 {
        let started = phone.ask_to_leave();
        let done = drive_workflow(&phone.host, &mut phone.state, &mut server, started);
        let result = &done["lastWorkflowResult"];
        assert_eq!(result["ok"], false, "{done}");
        assert!(result.to_string().contains("removed"), "{done}");
        let told = done["effects"].as_array().unwrap().iter().any(|effect| {
            effect["type"] == "invalidateSlices"
                && effect["sliceKeys"]
                    .as_array()
                    .is_some_and(|slices| slices.iter().any(|slice| slice == "runtime"))
        });
        assert!(told, "the page must learn of the removal: {done}");
    }
    assert_eq!(server.leave_requests.len(), 0);
    assert_eq!(phone.row().status, DeviceEnrollmentStatus::Removed);
    assert_eq!(phone.incidents(), 0, "a removal is no attack");
}

/// Live sync signs by itself what was changed before, such as a new folder.
#[test]
fn live_sync_signs_nothing_once_the_device_is_found_removed() {
    const ROOT_ID: &str = "10000000-0000-4000-8000-000000000001";
    for removed in [false, true] {
        let keys = RootKeys::new();
        let mut server = MockAuthServer::new(TEST_USER_ID);
        let mut phone = Install::enroll(&mut server, &keys);
        go_live(&phone.host, &mut phone.state);
        crate::test_host::upsert_synced_container_proto(
            &phone.host,
            &mut phone.state,
            ROOT_ID,
            "org-1",
            None,
            Some("Root"),
            Some(NOW_ISO),
        );
        let mut laptop = Install::enroll(&mut server, &keys);
        if removed {
            laptop.remove(&mut server, &keys, &phone.row().device_id);
        }
        phone.see_head(&server, &keys);

        let mut status = phone.ask_to_leave();
        let _ = crate::test_host::create_child_id_proto(
            &phone.host,
            &mut phone.state,
            ROOT_ID,
            Some("org-1"),
            "Trips",
            "seed",
        );
        while status["lastWorkflowResult"].is_null() {
            let id = status["pendingHttpRequestId"].as_u64().unwrap();
            status = answer_request(&phone.host, &mut phone.state, &mut server, &status, id);
        }
        assert_eq!(status["lastWorkflowResult"]["ok"], !removed, "{status}");
        // The first request for a folder reads what its parent is signed with.
        let next = find_http_effect(&status).map(|(_, _, url, _)| url);
        let reads = next.is_some_and(|url| url.ends_with("/writer-projections/query"));
        assert_eq!(reads, !removed, "{status}");
        let executor = &phone.state.sync.as_ref().unwrap().executor;
        assert_eq!(executor.is_some(), !removed, "live sync holds the keys");
    }
}

#[test]
fn only_a_second_old_device_list_is_a_security_incident() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut phone = Install::enroll(&mut server, &keys);
    let old = (server.links.clone(), server.head.clone());
    let _laptop = Install::enroll(&mut server, &keys);
    phone.see_head(&server, &keys);

    for old_answers in [1, 2] {
        let written = server.leave_requests.len();
        let mut status = phone.ask_to_leave();
        let list = (server.links.clone(), server.head.clone());
        (server.links, server.head) = old.clone();
        for _ in 0..old_answers {
            let id = status["pendingHttpRequestId"]
                .as_u64()
                .unwrap_or_else(|| panic!("no request is pending: {status}"));
            status = answer_request(&phone.host, &mut phone.state, &mut server, &status, id);
        }
        (server.links, server.head) = list;
        let result = drive_workflow(&phone.host, &mut phone.state, &mut server, status);
        let ok = old_answers == 1;
        assert_eq!(result["lastWorkflowResult"]["ok"], ok, "{result}");
        assert_eq!(server.leave_requests.len() - written, usize::from(ok));
        assert_eq!(phone.incidents(), usize::from(!ok));
        // Leaves the row behind the checkpoint again for the second round.
        let _tablet = Install::enroll(&mut server, &keys);
        phone.see_head(&server, &keys);
    }
}

#[test]
fn a_forked_device_list_is_a_security_incident_at_once() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut phone = Install::enroll(&mut server, &keys);
    let mut forked = server.clone();
    let _laptop = Install::enroll(&mut server, &keys);
    phone.see_head(&server, &keys);

    // Another second device, at the version where this one has seen the laptop.
    forked.installs = server.installs;
    let _tablet = Install::enroll(&mut forked, &keys);
    assert_eq!(forked.links.len(), server.links.len());
    assert_ne!(forked.head, server.head);
    let result = phone.leave(&mut forked);
    assert_eq!(result["ok"], false, "{result}");
    assert_eq!(forked.leave_requests.len(), 0);
    assert_eq!(phone.incidents(), 1, "{result}");
}

#[test]
fn a_share_is_signed_only_by_the_device_that_it_names() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut phone = Install::enroll(&mut server, &keys);
    let own = phone.row().device_id;
    // This install's own device may sign. Then live sync is what a share lacks here.
    for (device_id, why) in [("laptop-1", "another device"), (&own, "installed sync")] {
        let mut author = tearleads_proto::engine::v1::SyncAuthorCredentials::default();
        ORG_ID.clone_into(&mut author.organization_id);
        TEST_USER_ID.clone_into(&mut author.signer_user_id);
        author.signer_device_id = Some(device_id.to_owned());
        author.use_enrolled_device_signer = true;
        let req = crate::test_host::share_container_req(author, "ctr-root", TEST_USER_ID, "read");
        let refused =
            crate::test_host::remote_container_mutation_proto(&phone.host, &mut phone.state, &req);
        assert!(refused.effects.is_empty(), "{refused:?}");
        let res = crate::test_host::last_remote_workflow_result(&refused);
        let error = res.error.as_deref().unwrap();
        assert!(error.contains(why), "{device_id}: {error}");
        assert_eq!(phone.incidents(), 0);
    }
}

#[test]
fn a_started_workflow_keeps_its_signer_when_the_enrollment_changes() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut phone = Install::enroll(&mut server, &keys);
    let started = phone.ask_to_leave();
    let _laptop = Install::enroll(&mut server, &keys);
    phone.see_head(&server, &keys);
    let done = drive_workflow(&phone.host, &mut phone.state, &mut server, started);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(server.leave_requests.len(), 1);
}

#[test]
fn the_enrolled_row_opens_what_is_sealed_to_the_user_without_live_sync() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let phone = Install::enroll(&mut server, &keys);
    let sync = phone.state.sync.as_ref().unwrap();
    assert!(sync.executor.is_none(), "live sync has installed no keys");
    let mut held = tearleads_engine::sync::mutations::CallerUnwrapKeys::default();
    add_enrolled_user_keys(
        &mut HostStoragePort::new(&phone.host),
        sync.engine.config(),
        &mut held,
    )
    .unwrap();
    assert_eq!(held.user_secret_keys_by_fingerprint.len(), 1);
}
