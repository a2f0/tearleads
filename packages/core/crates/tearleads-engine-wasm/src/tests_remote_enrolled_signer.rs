//! Workflows that the page asks this install's enrolled device to sign. The page
//! sends no key, and the workflow never runs with one that is out of date.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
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

use crate::commands_enrolled_signer::add_enrolled_user_keys;
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync_fixtures::find_http_effect;
use crate::tests_remote_auth_ops::{call_ok, first_http};
use crate::tests_remote_mutations_fixtures::{
    ActorFixture, build_root_projection, build_share_command_params,
};
use crate::tests_remote_org_groups::{ORG_ID, known_organization};
use crate::tests_remote_org_removed_device::go_live;
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, drive_workflow, enroll_root,
};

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

    fn call(&mut self, operation: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, operation, params)
    }

    /// Removes another device of the user.
    fn remove(&mut self, server: &mut MockAuthServer, keys: &RootKeys, device_id: &str) {
        let started = self.call(
            "remoteAuthWorkflow",
            &json!({
                "operation": "removeDevice",
                "userId": TEST_USER_ID,
                "targetDeviceId": device_id,
                "rootSigningPublicKeyBase64": keys.verify,
                "rootRecoveryPublicKeyBase64": keys.encap,
                "actor": { "kind": "enrolledDevice" },
            }),
        );
        let removed = drive_workflow(&self.host, &mut self.state, server, started);
        assert_eq!(removed["lastWorkflowResult"]["ok"], true, "{removed}");
    }

    /// Asks the enrolled device to sign a request to leave an organization.
    fn ask_to_leave(&mut self) -> Value {
        self.call(
            "remoteOrgWorkflow",
            &json!({
                "operation": "leaveOrganization",
                "organizationId": ORG_ID,
                "userId": TEST_USER_ID,
                "actor": { "kind": "enrolledDevice" },
                "nowIso": NOW_ISO,
            }),
        )
    }

    fn leave(&mut self, server: &mut MockAuthServer) -> Value {
        let started = self.ask_to_leave();
        drive_workflow(&self.host, &mut self.state, server, started)["lastWorkflowResult"].clone()
    }

    fn incidents(&mut self) -> usize {
        let listed = self.call("listSecurityIncidents", &json!({}));
        listed["incidents"].as_array().unwrap().len()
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
        let root = json!({
            "id": ROOT_ID, "organizationId": "org-1", "displayName": "Root",
            "effectiveAccessLevel": "admin", "serverCreatedAt": NOW_ISO,
        });
        let _ = phone.call("upsertContainer", &root);
        let mut laptop = Install::enroll(&mut server, &keys);
        if removed {
            laptop.remove(&mut server, &keys, &phone.row().device_id);
        }
        phone.see_head(&server, &keys);

        let mut status = phone.ask_to_leave();
        let folder = json!({
            "parentId": ROOT_ID, "organizationId": "org-1", "name": "Trips",
            "runtimePeerSeed": "seed",
        });
        let _ = phone.call("createChildContainer", &folder);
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
    let alice = ActorFixture::new(0x11, "org-1", TEST_USER_ID, "dev-a");
    let bob = ActorFixture::new(0x33, "org-1", "bob", "dev-b");
    let (projection, ..) = build_root_projection(&phone.host, "org-1", "ctr-root", &alice);
    let mut params = build_share_command_params(&alice, &bob, &projection);
    let row = phone.row();
    let mut share_as = |phone: &mut Install, device_id: &str| {
        params["author"] = json!({
            "organizationId": "org-1",
            "signerUserId": TEST_USER_ID,
            "signerDeviceId": device_id,
            "useEnrolledDeviceSigner": true,
        });
        phone.call("remoteContainerMutation", &params)
    };

    let refused = share_as(&mut phone, "laptop-1")["lastWorkflowResult"].clone();
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(refused.to_string().contains("another device"), "{refused}");

    // Another device signed the folder. It is new here, and without live sync nothing
    // can be read that tells who founded its organization.
    let refused = share_as(&mut phone, &row.device_id);
    assert_eq!(refused["effects"], json!([]), "{refused}");
    let error = refused["lastWorkflowResult"]["error"].as_str().unwrap();
    assert!(error.contains("is stale"), "{error}");
    assert_eq!(phone.incidents(), 0);

    // A folder that this device has accepted before needs no live sync.
    let accepted = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: "org-1".to_owned(),
        object_id: "ctr-root".to_owned(),
        epoch: 1,
        manifest_hash: projection["path"][0]["manifestHash"]
            .as_str()
            .unwrap()
            .to_owned(),
        updated_at: NOW_ISO.to_owned(),
    };
    let mut storage = HostStoragePort::new(&phone.host);
    let _ = advance_access_manifest_checkpoint(&mut storage, &accepted).unwrap();
    let sent = share_as(&mut phone, &row.device_id);
    let body = sent["effects"][0]["bodyBase64"]
        .as_str()
        .unwrap_or_else(|| panic!("no share was sent: {sent}"));
    let body: Value = serde_json::from_slice(&decode_canonical_base64(body).unwrap()).unwrap();
    assert!(
        body.to_string().contains(&name_at_head(&server, &row)),
        "{body}"
    );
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
