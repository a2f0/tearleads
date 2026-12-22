//! A member whom Alice's device has never met. The page asks who they are before it
//! changes a group with them. The server answers, and it can make up both the keys and
//! the row of the list that it sends with them.

use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;

use super::*;

impl Installs {
    /// Bob is in the group, and Alice's device knows nothing of him but the policies.
    fn with_bob_in_the_group() -> Self {
        let mut installs = Self::new(Some("active"));
        let change = installs.with_bob(GROUP_ID);
        let _ = installs.server.commit("addUserToGroup", &change);
        installs.load_policies();
        assert_eq!(installs.pinned(), None);
        installs
    }

    /// The fingerprint of the root key that Alice's device takes for Bob's.
    fn pinned(&self) -> Option<String> {
        let storage = &mut HostStoragePort::new(&self.device.host);
        let pin = get_trusted_user_identity_pin(storage, API, BOB_ID).unwrap();
        pin.map(|pin| pin.signing_key_fingerprint)
    }

    /// Bob's own.
    fn bobs(&self) -> Option<String> {
        Some(self.server.fx.bob.signing_fp.clone())
    }

    /// Asks who `user_id` is, as the page does. Returns what the engine does first.
    fn ask_who_is(&mut self, user_id: &str) -> Value {
        let listed = match user_id {
            USER_ID => &self.server.fx.alice,
            _ => self.served_bob(),
        };
        let request = json!({
            "operation": "importVerifiedUser",
            "organizationId": ORG_ID,
            "userId": user_id,
            "provenance": "observed",
            "expectedSigningKeyFingerprint": listed.signing_fp,
            "useCachedPin": true,
        });
        let Groups { host, state, .. } = &mut self.device;
        call_ok(host, state, "remoteOrgWorkflow", &request)
    }

    fn import_bob(&mut self) -> Value {
        let asked = self.ask_who_is(BOB_ID);
        self.serve(asked)
    }

    /// Lets Alice join the group that Bob is in. Returns the commit, or why there is none.
    fn change_group(&mut self) -> Value {
        let imported = self.import_bob();
        if imported["ok"] != true {
            return imported;
        }
        let Groups { host, state, .. } = &mut self.device;
        let read = json!({
            "operation": "deviceStateRead",
            "userId": BOB_ID,
            "rootSigningPublicKeyBase64": imported["data"]["signingPublicKey"],
            "rootRecoveryPublicKeyBase64": imported["data"]["encapsulationPublicKey"],
        });
        let started = call_ok(host, state, "remoteAuthWorkflow", &read);
        let devices = self.serve(started);
        if devices["ok"] != true {
            return devices;
        }
        let data = &devices["data"];
        let mut change = self.device.fx.alice.as_new_member(USER_ID);
        change["userTargets"] = json!([target_json(USER_ID, &self.device.fx.alice), {
            "userId": BOB_ID,
            "userDeviceStateHash": data["headStateHash"],
            "userKeyEpoch": data["headKeyEpoch"],
            "publicKeyBase64": data["headUserEncryptionPublicKey"],
            "keyFingerprint": data["headUserEncryptionKeyFingerprint"],
        }]);
        let asked = self.device.ask("addUserToGroup", &change);
        self.serve(asked)
    }

    fn incidents(&mut self) -> Value {
        let Groups { host, state, .. } = &mut self.device;
        call_ok(host, state, "listSecurityIncidents", &json!({}))["incidents"].clone()
    }
}

/// The server makes up a member, and later tells the truth.
#[test]
fn a_member_whom_the_server_makes_up_is_not_taken_for_the_real_one() {
    let mut installs = Installs::with_bob_in_the_group();
    installs.posing = Some(gen_keys(0xe1));
    let refused = installs.change_group();
    assert_eq!(refused["ok"], false, "{refused}");

    installs.posing = None;
    let commit = installs.change_group();
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
    assert_eq!(installs.pinned(), installs.bobs());
}

#[test]
fn a_member_whom_the_server_makes_up_is_reported() {
    let mut installs = Installs::with_bob_in_the_group();
    installs.posing = Some(gen_keys(0xe1));
    let refused = installs.import_bob();
    let error = refused["error"].as_str().unwrap();
    assert!(error.contains("signed policy names"), "{error}");
    assert_eq!(installs.pinned(), None);

    let incidents = installs.incidents();
    assert_eq!(incidents.as_array().unwrap().len(), 1, "{incidents}");
    assert_eq!(incidents[0]["code"], "hash_mismatch");
    assert_eq!(incidents[0]["objectKind"], "user");
    assert_eq!(incidents[0]["objectId"], BOB_ID);
}

/// The device that has met nobody asks for each member once.
#[test]
fn a_member_whom_a_signed_policy_names_is_pinned_and_known_from_then_on() {
    let mut installs = Installs::with_bob_in_the_group();
    let imported = installs.import_bob();
    assert_eq!(imported["ok"], true, "{imported}");
    assert_eq!(installs.pinned(), installs.bobs());
    assert_eq!(installs.incidents(), json!([]));

    // What the server says of him later changes nothing.
    installs.posing = Some(gen_keys(0xe1));
    let again = installs.ask_who_is(BOB_ID);
    assert_eq!(again["activeHttpRequestIds"], json!([]), "{again}");
    assert_eq!(installs.pinned(), installs.bobs());
}

/// The page may ask before it has loaded a policy that names the person. Then the
/// server's word is all there is, and it is not even asked.
#[test]
fn nobody_is_asked_about_somebody_whom_no_policy_names() {
    let mut installs = Installs::new(None);
    installs.status = Some("active");
    let asked = installs.ask_who_is(BOB_ID);
    assert_eq!(asked["activeHttpRequestIds"], json!([]), "{asked}");
    let answer = &asked["lastWorkflowResult"];
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["data"], json!({ "found": false }));
    assert_eq!(installs.pinned(), None);
}

/// Alice's own keys need no policy: the page compares them with the ones that it holds,
/// and it loads the first policies with them.
#[test]
fn the_signed_in_user_is_read_before_there_is_a_policy() {
    let mut installs = Installs::new(None);
    let device = &mut installs.device;
    (device.host, device.state) = setup_sync(true);
    let asked = installs.ask_who_is(USER_ID);
    let (_, _, url, _) = first_http(&asked);
    assert!(
        url.ends_with(&format!("/auth/user-identity/{USER_ID}")),
        "{url}"
    );
}

/// The answer gets lost, or the app is closed while it waits. Nothing is kept of the
/// question, and the next one is answered.
#[test]
fn a_question_without_an_answer_leaves_nothing_behind() {
    let mut installs = Installs::with_bob_in_the_group();
    let (id, ..) = first_http(&installs.ask_who_is(BOB_ID));
    let Groups { host, state, .. } = &mut installs.device;
    let lost = json!({ "requestId": id, "message": "Failed to fetch" });
    let failed = call_ok(host, state, "syncDeliverHttpError", &lost);
    let result = &failed["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{failed}");
    let error = result["error"].as_str().unwrap();
    assert!(error.contains("Failed to fetch"), "{error}");
    assert_eq!(installs.pinned(), None);

    let _ = first_http(&installs.ask_who_is(BOB_ID));
    let Groups { host, state, .. } = &mut installs.device;
    *state = start_app(host, USER_ID, true);
    assert_eq!(installs.pinned(), None);
    assert_eq!(installs.incidents(), json!([]));

    let commit = installs.change_group();
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
}
