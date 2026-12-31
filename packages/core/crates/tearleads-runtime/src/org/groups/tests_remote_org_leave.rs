//! A member asks to leave an organization by a request that names only the organization. The
//! engine reads which state of Members the request is about. A device that has met nobody
//! reads who founded the organization first, also before a change of a group.

use super::super::super::deleted_folders::store_folder;
use super::*;

/// Bob, signing with his open root identity.
fn signer_proto(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    bob: &TestKeys,
) -> tearleads_proto::engine::v1::RemotePrincipalSigner {
    let fp = bob.open_identity(host, state);
    tearleads_proto::engine::v1::RemotePrincipalSigner {
        user_id: BOB_ID.to_owned(),
        device_id: "root".to_owned(),
        signing_public_key: bob.verify_key.clone(),
        root_signing_key_fingerprint: fp,
    }
}

fn leave_req_proto(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    bob: &TestKeys,
) -> tearleads_proto::engine::v1::RemoteOrgWorkflowRequest {
    let mut req = crate::test_host::org_op_req(
        tearleads_proto::engine::v1::RemoteOrgWorkflowOperation::LeaveOrganization,
    );
    req.organization_id = Some(ORG_ID.to_owned());
    req.signer = Some(signer_proto(host, state, bob));
    req
}

/// A device of Bob's that has just signed in, and has met nobody.
struct NewDevice {
    host: NativeCallbackHost,
    state: WasmEngineState,
    /// Alice's device, which has all that the server has.
    server: Groups,
    /// The folder that the server shows.
    folder: Value,
}

impl NewDevice {
    fn new() -> Self {
        let server = Groups::new();
        let host = NativeCallbackHost::open_memory().unwrap();
        let state = start_app(&host, BOB_ID, true);
        server.fx.bob.verify_as(&host, BOB_ID);
        Self {
            host,
            state,
            folder: projection_batch(ORG_ID, &[&server.folder]),
            server,
        }
    }

    /// The device was told of the folder with the names of the groups.
    fn list_folders(&self) {
        store_folder(&self.host, FOLDER_ID, None, Some(&metadata_slot(ORG_ID)));
    }

    fn install_credentials(&mut self) {
        let mut bob = live_actor(&self.server.fx.bob, ORG_ID);
        BOB_ID.clone_into(&mut bob.author.signer_user_id);
        BOB_ID.clone_into(&mut bob.target.user_id);
        let mut req = bob.credentials_proto("seed");
        req.author.as_mut().unwrap().signer_device_id = Some("dev-1".to_owned());
        let _ = crate::test_host::sync_install_credentials_proto(&self.host, &mut self.state, &req);
    }

    /// Asks to leave. Returns what was read, and what the engine said last.
    fn ask_to_leave(&mut self) -> (Vec<String>, Value) {
        let req = leave_req_proto(&self.host, &mut self.state, &self.server.fx.bob);
        self.ask(&req)
    }

    /// Asks to delete a group that is gone, as [`Self::ask_to_leave`] does.
    fn ask_to_delete_a_group(&mut self) -> (Vec<String>, Value) {
        let bob = &self.server.fx.bob;
        let mut req = self.server.request_proto("deleteGroup", &json!({}));
        let commit = req.group_commit.as_mut().unwrap();
        "99999999-0000-4000-8000-000000000001".clone_into(&mut commit.group_id);
        let scope = commit.scope.as_mut().unwrap();
        BOB_ID.clone_into(&mut scope.user_id);
        bob.signing_fp.clone_into(&mut scope.signing_fingerprint);
        let mut bob_author = live_actor(bob, ORG_ID)
            .credentials_proto("seed")
            .author
            .take()
            .unwrap();
        BOB_ID.clone_into(&mut bob_author.signer_user_id);
        commit.author = Some(bob_author);
        self.ask(&req)
    }

    /// Asks for `req`, and answers what the engine reads.
    fn ask(
        &mut self,
        req: &tearleads_proto::engine::v1::RemoteOrgWorkflowRequest,
    ) -> (Vec<String>, Value) {
        let Groups { host, fx, .. } = &self.server;
        // Alice signs with her root key.
        let no_devices = json!({ "head": null, "links": [] });
        let identity = fx.alice.identity(USER_ID);
        let answer = |path: &str| {
            let (before, id) = path.rsplit_once('/').unwrap();
            match (before, id) {
                (_, "query") => Some(self.folder.clone()),
                ("/auth/user-identity", USER_ID) => Some(identity.clone()),
                ("/auth/device-states", USER_ID) => Some(no_devices.clone()),
                (of, "policy") => Some(served_policy(host, of.rsplit('/').next().unwrap())),
                _ => None,
            }
        };
        ask_and_answer(&self.host, &mut self.state, req, answer)
    }
}

/// Has Bob ask to leave, and answers what the engine reads up to the first request that
/// `answer` knows nothing of. Returns the paths of the reads, and what the engine said last.
fn ask_to_leave(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    bob: &TestKeys,
    answer: impl Fn(&str) -> Option<Value>,
) -> (Vec<String>, Value) {
    let req = leave_req_proto(host, state, bob);
    ask_and_answer(host, state, &req, answer)
}

/// Asks for `req`, as [`ask_to_leave`] does.
fn ask_and_answer(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    req: &tearleads_proto::engine::v1::RemoteOrgWorkflowRequest,
    answer: impl Fn(&str) -> Option<Value>,
) -> (Vec<String>, Value) {
    let mut next = crate::test_host::proto_status_to_test_json(
        &crate::test_host::remote_org_proto(host, state, req),
    );
    let mut read = Vec::new();
    while next["lastWorkflowResult"].is_null() {
        let (id, _, url, _) = find_http_effect(&next).unwrap();
        let path = url.strip_prefix(API).unwrap().split('?').next().unwrap();
        let Some(answer) = answer(path) else {
            break;
        };
        read.push(path.to_owned());
        next = deliver_json(host, state, id, 200, &answer);
    }
    (read, next)
}

fn policy_path(kind: &str, id: &str) -> String {
    format!("/principals/{kind}/{id}/policy")
}

/// The request that `step` files names the state of Members that `server` has.
fn assert_files_for_members_of(server: &NativeCallbackHost, step: &Value) -> u64 {
    let (id, method, url, body) = first_http(step);
    assert_eq!(method, "PUT", "{url}");
    let path = format!("/organization-memberships/{ORG_ID}/leave-request");
    assert!(url.ends_with(&path), "{url}");
    assert_eq!(body["userId"], BOB_ID);
    assert_ne!(body["signature"].as_str().unwrap(), "");
    let named = &body["membersHead"];
    assert_eq!(named["principalId"], MEMBER_GRP);
    let members = &served_policy(server, MEMBER_GRP)["currentState"];
    for field in ["version", "keyEpoch", "stateHash", "keyFingerprint"] {
        assert_eq!(named[field], members[field], "{field}");
    }
    id
}

fn membership(paused: bool, leave_requested_at: Option<&str>) -> Value {
    json!({
        "organizationId": ORG_ID,
        "isPersonalOrganizationOwner": false,
        "syncPaused": paused,
        "leaveRequestedAt": leave_requested_at,
    })
}

/// Members changed when Bob joined them, and this device has not heard of it.
#[test]
fn a_member_asks_to_leave_the_members_that_the_server_has() {
    let Shared {
        groups:
            Groups {
                host,
                mut state,
                fx,
                ..
            },
        server,
        ..
    } = Shared::new();
    let known = &served_policy(&host, MEMBER_GRP)["currentState"];
    let newest = &served_policy(&server, MEMBER_GRP)["currentState"];
    assert_ne!(known["stateHash"], newest["stateHash"]);

    let answer = |path: &str| {
        let of = path.strip_suffix("/policy")?;
        Some(served_policy(&server, of.rsplit('/').next().unwrap()))
    };
    let (read, step) = ask_to_leave(&host, &mut state, &fx.bob, answer);
    assert_eq!(read.first(), Some(&policy_path("organization", ORG_ID)));
    let id = assert_files_for_members_of(&server, &step);
    let done = deliver_json(&host, &mut state, id, 200, &membership(true, Some(NOW_ISO)));
    let data = &done["lastWorkflowResult"]["data"];
    assert_eq!(data["outcome"], "filed", "{done}");
    assert_eq!(data["membership"]["leaveRequestedAt"], NOW_ISO);

    let mut withdraw_req = crate::test_host::org_op_req(
        tearleads_proto::engine::v1::RemoteOrgWorkflowOperation::LeaveOrganization,
    );
    withdraw_req.organization_id = Some(ORG_ID.to_owned());
    withdraw_req.withdraw = true;
    let asked = crate::test_host::remote_org_proto(&host, &mut state, &withdraw_req);
    let (id, method, ..) = crate::test_host::find_proto_http(&asked).unwrap();
    assert_eq!(method, "DELETE");
    let done = deliver_json(&host, &mut state, id, 200, &membership(false, None));
    let data = &done["lastWorkflowResult"]["data"];
    assert_eq!(data["outcome"], "withdrawn", "{done}");
}

/// The folder with the names of the groups shows who founded the organization, and so who
/// may sign its policy.
#[test]
fn a_new_device_reads_who_founded_the_organization_before_it_asks_to_leave() {
    let mut device = NewDevice::new();
    device.list_folders();
    device.install_credentials();
    let (read, step) = device.ask_to_leave();
    let folder = read.iter().position(|path| path.ends_with("/query"));
    let of_organization = policy_path("organization", ORG_ID);
    let policy = read.iter().position(|path| *path == of_organization);
    assert!(folder.is_some() && folder < policy, "{read:?}");
    let _ = assert_files_for_members_of(&device.server.host, &step);
}

/// In the first moments of a new device. The page lists the folders and asks again.
#[test]
fn a_device_that_does_not_know_the_organization_yet_sends_nothing() {
    for (is_listed, is_live) in [(false, true), (true, false)] {
        let mut device = NewDevice::new();
        if is_listed {
            device.list_folders();
        }
        if is_live {
            device.install_credentials();
        }
        let (read, done) = device.ask_to_leave();
        assert_eq!(read, Vec::<String>::new());
        let result = &done["lastWorkflowResult"];
        assert_eq!(result["data"], json!({ "outcome": "not_ready" }), "{done}");
    }
}

/// Which folder is the one with the names is what the server says until its state is read.
/// The engine reads the policy to check who signed the folder, and files nothing yet.
#[test]
fn another_folder_does_not_show_who_founded_the_organization() {
    let mut device = NewDevice::new();
    device.list_folders();
    device.install_credentials();
    let alice = live_actor(&device.server.fx.alice, ORG_ID);
    let other = container(&device.server.host, FOLDER_ID, None, None, &alice);
    device.folder = projection_batch(ORG_ID, &[&other]);
    let (_, done) = device.ask_to_leave();
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["data"], json!({ "outcome": "not_ready" }), "{done}");
}

/// The page may ask before live sync has met whoever signed the policy. It has the folders
/// listed, and asks again.
#[test]
fn a_new_device_reads_who_founded_the_organization_before_a_change_of_a_group() {
    let of_organization = policy_path("organization", ORG_ID);
    let mut device = NewDevice::new();
    device.install_credentials();
    let (read, done) = device.ask_to_delete_a_group();
    assert_eq!(read, [of_organization.as_str()]);
    let data = &done["lastWorkflowResult"]["data"];
    assert_eq!(*data, json!({ "outcome": "not_ready" }), "{done}");

    device.list_folders();
    let (read, done) = device.ask_to_delete_a_group();
    let folder = read.iter().position(|path| path.ends_with("/query"));
    let verified = read.iter().rposition(|path| *path == of_organization);
    assert!(folder.is_some() && folder < verified, "{read:?}");
    assert_eq!(
        done["lastWorkflowResult"]["data"]["outcome"], "already_so",
        "{done}"
    );
}
