//! A member whom Alice's device has never met. The page asks who they are before it
//! changes a group with them. The server answers, and it can make up the keys, the
//! devices and the row of the list that it sends with them.

use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;

use super::*;

/// The organization that Eve administers, and its groups.
const EVES_ORG: &str = "99999999-9999-4999-8999-999999999999";
const EVES_ADMINS: &str = "aaaaaaaa-9999-4999-8999-999999999999";
const EVES_MEMBERS: &str = "bbbbbbbb-9999-4999-8999-999999999999";

/// Whose keys Eve and the server pass off as Bob's.
fn false_bob() -> TestKeys {
    gen_keys(0xe1)
}

/// What the server has of Eve's organization. Alice is a member, and a Bob with
/// `bob`'s keys.
fn eves_organization(alice: &TestKeys, bob: &TestKeys) -> NativeCallbackHost {
    let (server, _) = setup_sync(true);
    let eve = gen_keys(0xa1);
    let people = [
        (EVE_ID, "admin", &eve),
        (USER_ID, "member", alice),
        (BOB_ID, "member", bob),
    ];
    for (id, _, keys) in people {
        keys.verify_as(&server, id);
    }
    let people = people.map(|(id, role, keys)| keys.group_member(id, role));
    let (entries, targets): (Vec<_>, Vec<_>) = people.into_iter().unzip();
    let storage = &mut HostStoragePort::new(&server);
    let signer = PrincipalSigner {
        user_id: EVE_ID,
        device_id: "root",
        signing_public_key: &eve.verify_key,
        signing_secret_key: &eve.sign_key,
        checkpoints: RecipientCheckpoints::load_with_identities(storage).unwrap(),
    };
    let rng = &mut HostRng::new(&server);
    let groups = [(EVES_ADMINS, 1), (EVES_MEMBERS, 3)].map(|(group_id, count)| {
        let group = InitialGroupPolicyInput {
            group_id,
            payload_ciphertext: "ct-sys",
            initial_projection: &entries[..count],
            initial_member_targets: &targets[..count],
            initial_grants: &[],
            external_authority: None,
            signed_at: NOW_ISO,
        };
        build_initial_group_policy(rng, &signer, &group).unwrap()
    });
    let directory = InitialOrgPolicyInput {
        organization_id: EVES_ORG,
        admin_group_id: EVES_ADMINS,
        member_group_id: EVES_MEMBERS,
        group_heads: &[groups[0].head.clone(), groups[1].head.clone()],
        founder_projection: &entries[0],
        founder_target: &targets[0],
        signed_at: NOW_ISO,
    };
    let directory = build_initial_organization_policy(rng, &signer, &directory).unwrap();
    for policy in groups.iter().chain([&directory]) {
        cache_policy(&server, &policy.request_json);
    }
    server
}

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
    fn bobs(&self) -> String {
        self.server.fx.bob.signing_fp.clone()
    }

    /// Alice's device reads the Members of Eve's organization, who name a false Bob.
    fn read_eves_organization(&mut self) {
        let server = eves_organization(&self.device.fx.alice, &false_bob());
        let eve = gen_keys(0xa1);
        let read = json!({
            "operation": "loadPolicyHistory",
            "organizationId": EVES_ORG,
            "principalType": "group",
            "principalId": EVES_MEMBERS,
            "signers": [{
                "userId": EVE_ID,
                "signingPublicKeyBase64": encode_canonical_base64(&eve.verify_key),
            }],
        });
        let Groups { host, state, .. } = &mut self.device;
        let mut next = call_ok(host, state, "remoteOrgWorkflow", &read);
        while next["activeHttpRequestIds"] != json!([]) {
            let (id, _, url, _) = first_http(&next);
            let mut ids = [EVES_ORG, EVES_ADMINS, EVES_MEMBERS].into_iter();
            let asked = ids.find(|id| url.contains(&format!("/{id}/policy")));
            let answer = served_policy(&server, asked.unwrap_or_else(|| panic!("{url}")));
            next = deliver_json(host, state, id, 200, &answer);
        }
        assert_eq!(next["lastWorkflowResult"]["ok"], true, "{next}");
        assert_eq!(
            served_policy(host, EVES_MEMBERS),
            served_policy(&server, EVES_MEMBERS)
        );
    }

    /// Asks who Bob is, as the page does: for Alice's organization, and by the key that
    /// the server's list has. Returns what the engine does first.
    fn ask_who_bob_is(&mut self) -> Value {
        let listed = self.served_bob().signing_fp.clone();
        self.ask_for_bob(Some(ORG_ID), &listed)
    }

    fn ask_for_bob(&mut self, organization: Option<&str>, listed: &str) -> Value {
        let request = json!({
            "operation": "importVerifiedUser",
            "organizationId": organization,
            "userId": BOB_ID,
            "provenance": "observed",
            "expectedSigningKeyFingerprint": listed,
            "useCachedPin": true,
        });
        let Groups { host, state, .. } = &mut self.device;
        call_ok(host, state, "remoteOrgWorkflow", &request)
    }

    fn import_bob(&mut self) -> Value {
        let asked = self.ask_who_bob_is();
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

    /// The engine does not know Bob, and does not ask the server about him either.
    fn assert_not_asked(&mut self, organization: Option<&str>) {
        let listed = self.served_bob().signing_fp.clone();
        let asked = self.ask_for_bob(organization, &listed);
        assert_eq!(asked["activeHttpRequestIds"], json!([]), "{asked}");
        let answer = &asked["lastWorkflowResult"];
        assert_eq!(answer["ok"], true, "{answer}");
        assert_eq!(answer["data"], json!({ "found": false }));
        assert_eq!(self.pinned(), None);
    }

    fn incidents(&mut self) -> Value {
        let Groups { host, state, .. } = &mut self.device;
        call_ok(host, state, "listSecurityIncidents", &json!({}))["incidents"].clone()
    }
}

/// The server makes up a member, and later tells the truth. Then Alice can change the
/// group, as nothing is left of the lie but the report.
#[test]
fn a_member_whom_the_server_makes_up_is_not_taken_for_the_real_one() {
    let mut installs = Installs::with_bob_in_the_group();
    installs.posing = Some(false_bob());
    let refused = installs.change_group();
    assert_eq!(refused["groupPolicy"], Value::Null, "{refused}");

    installs.posing = None;
    let commit = installs.change_group();
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
    assert_eq!(installs.pinned(), Some(installs.bobs()));
}

/// It does not matter whether the server's list has the same lie or Bob's own key.
#[test]
fn a_member_whom_the_server_makes_up_is_reported() {
    for listed in [false_bob(), gen_keys(0x91)] {
        let mut installs = Installs::with_bob_in_the_group();
        installs.posing = Some(false_bob());
        let asked = installs.ask_for_bob(Some(ORG_ID), &listed.signing_fp);
        let refused = installs.serve(asked);
        let error = refused["error"].as_str().unwrap_or_default();
        let why = format!("held for user {BOB_ID} are not the ones that the signed policy names");
        assert!(error.contains(&why), "{refused}");
        assert_eq!(installs.pinned(), None);

        let incidents = installs.incidents();
        assert_eq!(incidents.as_array().unwrap().len(), 1, "{incidents}");
        assert_eq!(incidents[0]["code"], "hash_mismatch");
        assert_eq!(incidents[0]["operation"], "importVerifiedUser");
    }
}

/// The page expects other keys than the signed ones, which the server sends. It is told,
/// whether or not Bob is known already, and the server has not lied.
#[test]
fn a_member_has_the_keys_that_the_page_expects() {
    let mut installs = Installs::with_bob_in_the_group();
    for pinned in [None, Some(installs.bobs())] {
        assert_eq!(installs.pinned(), pinned);
        let asked = installs.ask_for_bob(Some(ORG_ID), &false_bob().signing_fp);
        let refused = installs.serve(asked);
        let error = refused["error"].as_str().unwrap_or_default();
        assert!(
            error.contains("does not match expected fingerprint"),
            "{refused}"
        );
        assert_eq!(installs.pinned(), pinned);
        let _ = installs.import_bob();
    }
    assert_eq!(installs.incidents(), json!([]));
}

/// The device that has met nobody asks for each member once.
#[test]
fn a_member_whom_a_signed_policy_names_is_pinned_and_known_from_then_on() {
    let mut installs = Installs::with_bob_in_the_group();
    let imported = installs.import_bob();
    assert_eq!(imported["ok"], true, "{imported}");
    assert_eq!(installs.pinned(), Some(installs.bobs()));
    assert_eq!(installs.incidents(), json!([]));

    // What the server says of him later changes nothing.
    installs.posing = Some(false_bob());
    let again = installs.ask_for_bob(Some(ORG_ID), &installs.bobs());
    assert_eq!(again["activeHttpRequestIds"], json!([]), "{again}");
    let answer = &again["lastWorkflowResult"];
    assert_eq!(
        (&answer["ok"], &answer["data"]),
        (&json!(true), &imported["data"])
    );
    assert_eq!(installs.pinned(), Some(installs.bobs()));
}

/// The page may ask before it has loaded a policy that names the person. Then the
/// server's word is all there is, and it is not even asked.
#[test]
fn nobody_is_asked_about_somebody_whom_no_policy_names() {
    let mut installs = Installs::new(None);
    installs.status = Some("active");
    installs.assert_not_asked(Some(ORG_ID));
}

/// The policies of every organization are on the device. If the page does not say in which
/// one Alice acts, none of them counts.
#[test]
fn nobody_is_asked_about_without_an_organization() {
    let mut installs = Installs::with_bob_in_the_group();
    installs.assert_not_asked(None);
}

/// The answer gets lost, or the app is closed while it waits. Nothing is kept of the
/// question, and the next one is answered.
#[test]
fn a_question_without_an_answer_leaves_nothing_behind() {
    let mut installs = Installs::with_bob_in_the_group();
    let (id, ..) = first_http(&installs.ask_who_bob_is());
    let Groups { host, state, .. } = &mut installs.device;
    let lost = json!({ "requestId": id, "message": "Failed to fetch" });
    let failed = call_ok(host, state, "syncDeliverHttpError", &lost);
    let result = &failed["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{failed}");
    let error = result["error"].as_str().unwrap();
    assert!(error.contains("Failed to fetch"), "{error}");
    assert_eq!(installs.pinned(), None);

    let _ = first_http(&installs.ask_who_bob_is());
    let Groups { host, state, .. } = &mut installs.device;
    *state = start_app(host, USER_ID, true);
    assert_eq!(installs.pinned(), None);
    assert_eq!(installs.incidents(), json!([]));

    let commit = installs.change_group();
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
}

/// Eve administers another organization that Alice is in, and says there that Bob has
/// other keys. In Alice's own organization that counts for nothing.
#[test]
fn another_organization_does_not_say_who_a_member_is() {
    let mut installs = Installs::with_bob_in_the_group();
    installs.read_eves_organization();
    let imported = installs.import_bob();
    assert_eq!(
        imported["data"]["signingKeyFingerprint"],
        installs.bobs(),
        "{imported}"
    );
    let commit = installs.change_group();
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
    assert_eq!(installs.pinned(), Some(installs.bobs()));
}

/// Only a folder is shared with Bob in Alice's organization. The server and Eve then
/// agree on who he is, and they are both wrong.
#[test]
fn another_organization_does_not_get_a_false_identity_pinned() {
    let mut installs = Installs::new(None);
    installs.status = Some("active");
    installs.read_eves_organization();
    installs.posing = Some(false_bob());
    let imported = installs.import_bob();
    assert_eq!(installs.pinned(), None, "{imported}");
    assert_eq!(imported["data"], json!({ "found": false }));
}

/// A group is stored as one of Alice's organization. But only the organization's signed
/// directory says which groups it has, and in which state.
#[test]
fn a_group_that_the_directory_does_not_name_does_not_count() {
    let mut installs = Installs::new(None);
    let server = eves_organization(&installs.device.fx.alice, &false_bob());
    let storage = &mut HostStoragePort::new(&server);
    let stray = get_current_principal_policy_bundle(storage, "group", EVES_MEMBERS);
    accept(&installs.device.host, &stray.unwrap().unwrap(), 1);
    installs.assert_not_asked(Some(ORG_ID));
}
