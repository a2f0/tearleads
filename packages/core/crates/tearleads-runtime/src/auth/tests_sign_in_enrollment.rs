//! A sign-in with the root key adds the install to the devices of the account, and the engine
//! repeats that by itself if it fails for a reason that can pass.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::DeviceEnrollmentStatus;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_proto::engine::v1 as pb;

use crate::auth::enrollment_retry::EnrollmentRetry;
use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::auth::tests_remote_org_removed_device::{go_live, live_key_epoch};
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, drive_workflow, new_install,
    serve_request, start_sync,
};
use crate::auth::tests_remote_unanswered_enrollment::{
    active_chain_device_ids, deliver_network_drop, read_enrollment,
};
use crate::org::tests_remote_unanswered_rotation::{Install, pending};

pub(crate) const LIST: &str = "/auth/device-states/";
pub(crate) const KEYS: &str = "/auth/device-state/keys";
pub(crate) const CHANGE: &str = "/auth/device-state";
pub(crate) const NOTHING: [&str; 0] = [];
/// What the server says to anything about folders.
pub(crate) const CROWDED: Option<(&str, Fault)> = Some(("/containers/", Fault::Answer(503)));

/// What becomes of a request whose path ends or starts as named.
#[derive(Clone, Copy)]
pub(crate) enum Fault {
    Answer(u16),
    /// Server answer with a typed JSON `code` (e.g. `409 user_device_state_conflict`).
    Code(u16, &'static str),
    /// Server answer with a raw JSON object body.
    Body(u16, &'static str),
    /// The server acts on it, but its answer does not arrive.
    Lost,
    /// The server does not know the key.
    UnknownKey,
    /// The server trusts this install from then on, if it does not do so already.
    Trusts,
}

/// A phone of the account, and an install that nobody has signed in on yet.
pub(crate) struct World {
    server: MockAuthServer,
    keys: RootKeys,
    phone: Install,
    pub(crate) laptop: Install,
    /// How many requests a fault spares before it strikes.
    spared: usize,
    /// How many times the server has begun to trust the laptop.
    trusted: usize,
}

pub(crate) struct Ended {
    pub(crate) paths: Vec<String>,
    pub(crate) result: Value,
    pub(crate) status: Value,
}

fn at(path: &str, wanted: &str) -> bool {
    path == wanted || (wanted.ends_with('/') && path.starts_with(wanted))
}

impl World {
    pub(crate) fn new() -> Self {
        let keys = RootKeys::new();
        let mut server = MockAuthServer::new(TEST_USER_ID);
        let phone = Install::enroll(&mut server, &keys);
        let (host, state) = new_install(&mut server, false);
        let laptop = Install { host, state };
        Self {
            server,
            keys,
            phone,
            laptop,
            spared: 0,
            trusted: 0,
        }
    }

    pub(crate) fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.laptop.host, &mut self.laptop.state, method, params)
    }

    pub(crate) fn offer(&self) -> Value {
        json!({
            "operation": "login",
            "claimToken": "a-token-for-this-sign-in",
            "addDevice": true,
            "signingPublicKeyBase64": self.keys.verify,
            "signingSecretKeyBase64": self.keys.sign,
            "recoveryPublicKeyBase64": self.keys.encap,
            "recoverySecretKeyBase64": self.keys.decap,
        })
    }

    pub(crate) fn start_sign_in(&mut self) -> Value {
        let asked = self.offer();
        self.call("remoteAuthWorkflow", &asked)
    }

    /// Answers what `status` asks for, and what follows from it.
    pub(crate) fn run(&mut self, mut status: Value, fault: Option<(&str, Fault)>) -> Ended {
        let mut paths = Vec::new();
        let mut result = Value::Null;
        for _ in 0..24 {
            if result.is_null() {
                result = status["lastWorkflowResult"].clone();
            }
            let Some(request) = pending(&status) else {
                return Ended {
                    paths,
                    result,
                    status,
                };
            };
            let path = request.url.replace("https://api.tearleads.test", "");
            let path = path.split('?').next().unwrap().to_owned();
            let Install { host, state } = &mut self.laptop;
            let mut fault = fault.filter(|(wanted, _)| at(&path, wanted));
            if fault.is_some() && self.spared > 0 {
                self.spared -= 1;
                fault = None;
            }
            paths.push(path);
            status = match fault {
                Some((_, Fault::Answer(code))) => {
                    deliver_json(host, state, request.id, code, &json!({ "error": "no" }))
                }
                Some((_, Fault::Code(code, err_code))) => deliver_json(
                    host,
                    state,
                    request.id,
                    code,
                    &json!({ "error": "no", "code": err_code }),
                ),
                Some((_, Fault::Body(code, raw))) => {
                    let body: Value = serde_json::from_str(raw).unwrap();
                    deliver_json(host, state, request.id, code, &body)
                }
                Some((_, Fault::Lost)) => {
                    let _ = serve_request(&mut self.server, &status, request.id);
                    let dropped = deliver_network_drop(host, state, request.id);
                    if let Some(wf) = dropped.last_workflow_result.as_ref()
                        && let Some(pb::sync_workflow_result::Result::RemoteWorkflow(rw)) =
                            wf.result.as_ref()
                    {
                        let data = rw
                            .data_json
                            .as_deref()
                            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                            .unwrap_or(Value::Null);
                        result = json!({
                            "ok": rw.ok,
                            "errorCode": rw.error_code,
                            "serverMayHaveCommitted": rw.server_may_have_committed,
                            "data": data,
                        });
                    }
                    if let Some((next_id, method, url, body)) =
                        crate::test_host::find_proto_http(&dropped)
                    {
                        let next_path = url.replace("https://api.tearleads.test", "");
                        paths.push(next_path.split('?').next().unwrap().to_owned());
                        let (code, answer) = self.server.handle(&method, &url, &body);
                        deliver_json(host, state, next_id, code, &answer)
                    } else {
                        let standing = match dropped.session_standing() {
                            pb::SessionStanding::Usable => "usable",
                            pb::SessionStanding::Renewing => "renewing",
                            pb::SessionStanding::SignInRequired => "sign_in_required",
                            pb::SessionStanding::Unspecified => "signed_out",
                        };
                        return Ended {
                            paths,
                            result,
                            status: json!({
                                "authenticated": dropped.authenticated,
                                "sessionStanding": standing,
                            }),
                        };
                    }
                }
                Some((_, Fault::UnknownKey)) => {
                    let unknown = json!({ "error": "Unknown fingerprint" });
                    deliver_json(host, state, request.id, 404, &unknown)
                }
                Some((_, Fault::Trusts)) => {
                    let (code, mut answer) = serve_request(&mut self.server, &status, request.id);
                    if sent_body(&status, request.id)["twoFactorDeviceToken"].is_null() {
                        self.trusted += 1;
                        answer["twoFactorDeviceToken"] = json!(format!("trust-{}", self.trusted));
                    }
                    deliver_json(host, state, request.id, code, &answer)
                }
                None => answer_request(host, state, &mut self.server, &status, request.id),
            };
        }
        panic!("it did not end: {paths:?}");
    }

    pub(crate) fn drain_proto(&mut self, status: &pb::SyncStatus, fault: Option<(&str, Fault)>) {
        let Some(id) = status.pending_http_request_id else {
            return;
        };
        let Some(http) = status.effects.iter().find_map(|eff| match &eff.effect {
            Some(pb::host_effect::Effect::SendHttp(http)) if http.request_id == id => Some(http),
            _ => None,
        }) else {
            return;
        };
        let path = http.url.replace("https://api.tearleads.test", "");
        let path = path.split('?').next().unwrap_or_default();
        let next = match fault.filter(|(wanted, _)| at(path, wanted)) {
            Some((_, Fault::Answer(code))) => deliver_json(
                &self.laptop.host,
                &mut self.laptop.state,
                id,
                code,
                &json!({ "error": "no" }),
            ),
            None => {
                let method = match pb::SyncHttpMethod::try_from(http.method).unwrap() {
                    pb::SyncHttpMethod::Post => "POST",
                    pb::SyncHttpMethod::Put => "PUT",
                    pb::SyncHttpMethod::Patch => "PATCH",
                    pb::SyncHttpMethod::Delete => "DELETE",
                    pb::SyncHttpMethod::Get | pb::SyncHttpMethod::Unspecified => "GET",
                };
                let body: Value = http
                    .body
                    .as_deref()
                    .and_then(|b| serde_json::from_slice(b).ok())
                    .unwrap_or(Value::Null);
                let (code, resp) = self.server.handle(method, &http.url, &body);
                deliver_json(&self.laptop.host, &mut self.laptop.state, id, code, &resp)
            }
            _ => panic!("unsupported fault on proto status"),
        };
        let _ = self.run(next, fault);
    }

    pub(crate) fn sign_in(&mut self, fault: Option<(&str, Fault)>) -> Ended {
        let started = self.start_sign_in();
        self.run(started, fault)
    }

    pub(crate) fn answer(&mut self, status: &Value, request_id: u64) -> Value {
        let Install { host, state } = &mut self.laptop;
        answer_request(host, state, &mut self.server, status, request_id)
    }

    /// Lets `ms` pass, and answers what the engine does by itself then.
    pub(crate) fn wait(&mut self, ms: u64, fault: Option<(&str, Fault)>) -> Ended {
        self.laptop.host.advance_ms(ms);
        let status = self.call("syncStep", &json!({}));
        self.run(status, fault)
    }

    pub(crate) fn stored(&self) -> Option<DeviceEnrollmentStatus> {
        read_enrollment(&self.laptop.host).map(|row| row.status)
    }

    pub(crate) fn is_open(&self) -> bool {
        let retry = &self.laptop.state.sync.as_ref().unwrap().enrollment_retry;
        !matches!(retry, EnrollmentRetry::Idle)
    }

    /// The account lists the phone and the laptop, and the laptop is signed in as itself.
    pub(crate) fn expect_added(&self) {
        assert_eq!(self.stored(), Some(DeviceEnrollmentStatus::Enrolled));
        let own = read_enrollment(&self.laptop.host).unwrap().device_id;
        let listed = active_chain_device_ids(&self.server);
        assert_eq!(listed.len(), 2, "{listed:?}");
        assert!(listed.contains(&own));
        assert!(!self.is_open());
    }

    pub(crate) fn remove_laptop(&mut self) {
        let own = read_enrollment(&self.laptop.host).unwrap().device_id;
        let started = self.phone.start_removal(&self.keys, &own);
        let Install { host, state } = &mut self.phone;
        let done = drive_workflow(host, state, &mut self.server, started);
        assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    }
}

fn sent_body(status: &Value, request_id: u64) -> Value {
    let effects = status["effects"].as_array().unwrap();
    let sent = effects.iter().find(|it| it["requestId"] == request_id);
    let body = decode_canonical_base64(sent.unwrap()["bodyBase64"].as_str().unwrap());
    serde_json::from_slice(&body.unwrap()).unwrap()
}

fn changes(paths: &[String]) -> usize {
    paths.iter().filter(|path| *path == CHANGE).count()
}

#[test]
fn a_sign_in_with_the_root_key_adds_the_install() {
    let mut world = World::new();
    let done = world.sign_in(None);
    assert_eq!(done.result["ok"], true, "{}", done.result);
    assert_eq!(done.status["authenticated"], true);
    world.expect_added();
    // The server has tied this session to the device, so there is no second one.
    assert_eq!((world.server.challenges, world.server.logouts), (1, 0));

    go_live(&world.laptop.host, &mut world.laptop.state);
    assert_eq!(live_key_epoch(&mut world.laptop.state), 1);
}

#[test]
fn a_sign_in_stands_and_the_engine_adds_the_install_later() {
    for (path, fault) in [
        (LIST, Fault::Answer(503)),
        (CHANGE, Fault::Answer(503)),
        (LIST, Fault::Lost),
        // The server has the device then, and must not get another one.
        (CHANGE, Fault::Lost),
    ] {
        let mut world = World::new();
        let done = world.sign_in(Some((path, fault)));
        assert_eq!(done.result["ok"], true, "{}", done.result);
        assert_eq!(done.status["authenticated"], true);
        assert!(done.result["data"]["enrollmentError"].is_string());
        assert!(world.is_open());

        let early = world.wait(4_000, None);
        assert_eq!(early.paths, NOTHING);
        let later = world.wait(1_000, None);
        world.expect_added();
        assert_eq!(later.status["sessionStanding"], "usable");
        assert_eq!(world.server.challenges, 1);
        assert!(later.result.is_null(), "no caller waits for it");
        assert_eq!(world.wait(86_400_000, None).paths, NOTHING);
    }
}

/// A tool that only looks something up would leave a device behind each time.
#[test]
fn a_sign_in_can_leave_the_devices_alone() {
    let mut world = World::new();
    let mut asked = world.offer();
    asked["signInOnly"] = json!(true);
    let started = world.call("remoteAuthWorkflow", &asked);
    let done = world.run(started, None);
    assert_eq!(done.result["ok"], true, "{}", done.result);
    assert_eq!(done.paths, ["/auth/challenge", "/auth/verify"]);
    assert_eq!(world.stored(), None);
    assert!(!world.is_open());
}

/// Without the timer the engine would wait for a request that never comes.
#[test]
fn the_engine_asks_to_be_woken_for_the_next_try() {
    let mut world = World::new();
    let done = world.sign_in(Some((LIST, Fault::Answer(503))));
    let effects = done.status["effects"].as_array().unwrap();
    let timer = effects.iter().find(|it| it["type"] == "scheduleTimer");
    assert_eq!(timer.expect("a timer")["delayMs"], 5_000);
}

#[test]
fn the_waits_between_the_tries_grow() {
    let mut world = World::new();
    let down = Some((LIST, Fault::Answer(503)));
    let _ = world.sign_in(down);
    for wait in [5_000, 10_000, 20_000, 40_000] {
        assert_eq!(world.wait(wait - 1, down).paths, NOTHING, "{wait}");
        assert_eq!(world.wait(1, down).paths.len(), 1, "{wait}");
    }
    let _ = world.wait(80_000, None);
    world.expect_added();
}

#[test]
fn a_refused_enrollment_leaves_no_keys_and_is_not_repeated() {
    let mut world = World::new();
    let done = world.sign_in(Some((CHANGE, Fault::Answer(403))));
    assert_eq!(done.result["ok"], true, "{}", done.result);
    assert_eq!(done.status["authenticated"], true);
    assert_eq!(world.stored(), None);
    assert!(!world.is_open());
    assert_eq!(world.wait(86_400_000, None).paths, NOTHING);
}

/// The answer to the enrollment before was lost, so the root key signs in to learn of it.
#[test]
fn a_sign_in_that_finds_its_device_on_the_list_goes_on_as_that_device() {
    let mut world = World::new();
    let _ = world.sign_in(Some((CHANGE, Fault::Lost)));
    let Install { host, state } = &mut world.laptop;
    start_sync(host, state, "someone-else", "dev-test", false);
    start_sync(host, state, TEST_USER_ID, "dev-test", false);
    assert!(!world.is_open(), "the user has changed");
    world.server.challenges = 0;

    let done = world.sign_in(None);
    assert_eq!(done.result["ok"], true, "{}", done.result);
    assert_eq!(changes(&done.paths), 0);
    assert_eq!(world.server.challenges, 2);
    world.expect_added();
}

/// The registration has added the install, and brings the challenge for this sign-in.
#[test]
fn a_sign_in_after_a_registration_does_not_look_for_its_device() {
    let mut world = World::new();
    let _ = world.sign_in(None);
    world.expect_added();
    let mut asked = world.offer();
    asked["challengeHex"] = json!("a".repeat(64));
    let started = world.call("remoteAuthWorkflow", &asked);
    let done = world.run(started, None);
    assert_eq!(done.result["ok"], true, "{}", done.result);
    let listed = done.paths.iter().filter(|path| at(path, LIST)).count();
    assert_eq!((listed, changes(&done.paths)), (0, 0), "{:?}", done.paths);
}

/// Its device was removed after the root key had looked at the list.
#[test]
fn a_sign_in_whose_device_the_server_does_not_know_keeps_no_session() {
    let mut world = World::new();
    let _ = world.sign_in(Some((CHANGE, Fault::Lost)));
    world.spared = 1;
    let done = world.sign_in(Some(("/auth/challenge", Fault::UnknownKey)));
    assert_eq!(done.result["ok"], false, "{}", done.result);
    assert_eq!(done.result["errorCode"], "device_unregistered");
    assert_eq!(done.status["sessionStanding"], "sign_in_required");
}

/// Otherwise the account would ask for a code again, or trust one install twice.
#[test]
fn a_sign_in_as_the_device_keeps_the_trust_that_the_root_key_got() {
    let mut world = World::new();
    let _ = world.sign_in(Some((CHANGE, Fault::Lost)));
    let done = world.sign_in(Some(("/auth/verify", Fault::Trusts)));
    assert_eq!(done.result["ok"], true, "{}", done.result);
    let workflow_id = done.result["requestId"].as_u64().unwrap();
    let offer = world.offer();
    let claimed_data = crate::test_host::take_remote_data_proto(
        &world.laptop.host,
        &mut world.laptop.state,
        workflow_id,
        offer["claimToken"].as_str().unwrap(),
    );
    assert_eq!(claimed_data["twoFactorDeviceToken"], "trust-1");
    assert_eq!(world.trusted, 1);
}

/// The session of the root key is better than none.
#[test]
fn a_sign_in_stands_if_the_one_as_the_device_fails() {
    let mut world = World::new();
    let _ = world.sign_in(Some((CHANGE, Fault::Lost)));
    // The first challenge is for the root key.
    world.spared = 1;
    let done = world.sign_in(Some(("/auth/challenge", Fault::Answer(503))));
    assert_eq!(done.result["ok"], true, "{}", done.result);
    assert_eq!(done.status["authenticated"], true);
    world.expect_added();
}

#[test]
fn a_sign_in_that_finds_its_device_removed_keeps_no_session() {
    let mut world = World::new();
    let _ = world.sign_in(Some((CHANGE, Fault::Lost)));
    world.remove_laptop();
    let ended = world.server.logouts;

    let done = world.sign_in(None);
    assert_eq!(done.result["ok"], false, "{}", done.result);
    assert_eq!(done.result["errorCode"], "device_removed");
    assert_eq!(world.stored(), Some(DeviceEnrollmentStatus::Removed));
    // The session that this sign-in replaces, and its own.
    assert_eq!(world.server.logouts, ended + 2, "{:?}", done.paths);
    assert_eq!(done.status["sessionStanding"], "sign_in_required");
    assert_eq!(changes(&done.paths), 0);
}

#[test]
fn a_later_try_that_finds_the_device_removed_ends_the_session() {
    let mut world = World::new();
    let _ = world.sign_in(Some((CHANGE, Fault::Lost)));
    world.remove_laptop();
    let ended = world.server.logouts;

    let later = world.wait(5_000, None);
    assert_eq!(world.stored(), Some(DeviceEnrollmentStatus::Removed));
    assert_eq!(world.server.logouts, ended + 1);
    // The page signs in again, and hears of the removal then.
    assert_eq!(later.status["sessionStanding"], "sign_in_required");
    assert!(!world.is_open());
    let refused = world.sign_in(None);
    assert_eq!(refused.paths, NOTHING);
    assert_eq!(refused.result["errorCode"], "device_removed");
}

#[test]
fn an_open_enrollment_follows_its_user_into_the_engine_that_syncs() {
    for (user_id, goes_on) in [(TEST_USER_ID, true), ("someone-else", false)] {
        let mut world = World::new();
        let Install { host, state } = &mut world.laptop;
        start_sync(host, state, "pre-auth-user", "dev-test", false);
        let done = world.sign_in(Some((LIST, Fault::Answer(503))));
        assert_eq!(done.result["ok"], true, "{}", done.result);

        let Install { host, state } = &mut world.laptop;
        start_sync(host, state, user_id, "dev-test", true);
        assert_eq!(world.is_open(), goes_on, "{user_id}");
        if goes_on {
            let _ = world.wait(5_000, None);
            world.expect_added();
        }
    }
}

/// Neither the session of that user nor the devices of the account change.
#[test]
fn a_sign_in_while_the_engine_syncs_for_somebody_else_is_refused() {
    let mut world = World::new();
    let Install { host, state } = &mut world.laptop;
    start_sync(host, state, "someone-else", "dev-test", true);
    let done = world.sign_in(None);
    assert_eq!(done.result["ok"], false, "{}", done.result);
    assert_eq!(changes(&done.paths), 0);
    assert_eq!(done.status["sessionStanding"], "usable");
    assert_eq!(world.stored(), None);
    assert!(!world.is_open());
}

#[test]
fn a_sign_out_ends_the_tries() {
    for is_sending in [false, true] {
        let mut world = World::new();
        let _ = world.sign_in(Some((LIST, Fault::Answer(503))));
        if is_sending {
            world.laptop.host.advance_ms(5_000);
            let status = world.call("syncStep", &json!({}));
            assert!(pending(&status).unwrap().url.contains(LIST));
        }
        let left = crate::test_host::sync_logout_proto(&world.laptop.host, &mut world.laptop.state);
        assert!(!world.is_open());
        assert!(left.last_workflow_result.is_none(), "{left:?}");
        assert_eq!(world.stored(), None);
    }
}

#[test]
fn a_lost_network_puts_the_try_off_until_it_is_back() {
    let mut world = World::new();
    let _ = world.sign_in(Some((LIST, Fault::Answer(503))));
    world.laptop.host.advance_ms(5_000);
    let status = world.call("syncStep", &json!({}));
    assert!(pending(&status).unwrap().url.contains(LIST));

    let offline =
        crate::test_host::sync_set_online_proto(&world.laptop.host, &mut world.laptop.state, false);
    assert_eq!(offline.last_workflow_result, None, "{offline:?}");
    assert_eq!(world.wait(60_000, None).paths, NOTHING);
    let online =
        crate::test_host::sync_set_online_proto(&world.laptop.host, &mut world.laptop.state, true);
    world.drain_proto(&online, None);
    world.expect_added();
}

#[test]
fn the_network_or_a_person_can_end_the_wait() {
    for is_online_toggle in [true, false] {
        let mut world = World::new();
        let _ = world.sign_in(Some((LIST, Fault::Answer(503))));
        let status = if is_online_toggle {
            let _ = crate::test_host::sync_set_online_proto(
                &world.laptop.host,
                &mut world.laptop.state,
                false,
            );
            crate::test_host::sync_set_online_proto(
                &world.laptop.host,
                &mut world.laptop.state,
                true,
            )
        } else {
            crate::test_host::sync_reset_crawl_proto(
                &world.laptop.host,
                &mut world.laptop.state,
                None,
            )
        };
        // It also asks for the folders, which this server does not have.
        world.drain_proto(&status, CROWDED);
        let _ = world.wait(0, CROWDED);
        world.expect_added();
    }
}
