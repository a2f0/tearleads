//! A group belongs to the one organization that this device verified it for.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};

use super::super::names::cached_group;
use super::*;

/// Changes what this device has recorded.
fn record(host: &NativeCallbackHost, sql: &str, values: [&str; 2]) {
    let _ = HostStoragePort::new(host)
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: values.map(|it| SqlValue::Text(it.to_owned())).into(),
        })
        .unwrap();
}

fn record_owner(host: &NativeCallbackHost, organization_id: &str) {
    let sql = "UPDATE principal_policy_checkpoints SET organization_id = ?1 \
               WHERE principal_id = ?2";
    record(host, sql, [organization_id, GROUP_ID]);
}

/// Alice signs in on a new device, opens a folder and shares it with Bob. The
/// answer to the query has nothing about the group that the folder names.
#[test]
fn a_new_device_shares_a_folder_of_a_group_that_it_has_not_read() {
    let elsewhere = Shared::new();
    let mut groups = Groups::live();
    pin_identity(&groups.host, USER_ID, &groups.fx.alice);
    let query = json!({ "containerIds": [CONTAINER_ID] });
    let asked = call_ok(
        &groups.host,
        &mut groups.state,
        "syncQueryContainerProjections",
        &query,
    );
    let (id, _, url, _) = first_http(&asked);
    assert!(url.ends_with("/writer-projections/query"), "{url}");
    let answer = served(&elsewhere.projection);
    let found = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
    let folder = &found["lastWorkflowResult"]["results"][0]["projection"];
    assert_eq!(folder["containerId"], CONTAINER_ID, "{found}");

    let with_bob =
        json!({ "recipient": { "kind": "user", "userId": BOB_ID, "accessLevel": "read" } });
    let next = groups.ask_container("share", folder, &with_bob);
    assert_ne!(next["effects"], json!([]), "{next}");
    let (_, _, url, _) = first_http(&next);
    assert!(url.ends_with("/share"), "{url}");
}

const OTHER_ORG: &str = "99999999-9999-4999-8999-999999999999";

/// The first policy of [`OTHER_ORG`], which `founder` signed on another device, as
/// the server answers a request for it.
fn policy_founded_by(groups: &Groups, founder: &LiveActor, keys: &TestKeys) -> Value {
    let fx = &groups.fx;
    let heads = [&fx.admins, &fx.members.request_json]
        .map(|policy| compute_authored_policy_head(policy).unwrap());
    let (projection, target) = keys.group_member(&founder.author.signer_user_id, "admin");
    let (elsewhere, _) = setup_sync(true);
    keys.verify_as(&elsewhere, &founder.author.signer_user_id);
    let mut storage = HostStoragePort::new(&elsewhere);
    let policy = build_initial_organization_policy(
        &mut HostRng::new(&elsewhere),
        &PrincipalSigner {
            user_id: &founder.author.signer_user_id,
            device_id: "root",
            signing_public_key: &keys.verify_key,
            signing_secret_key: &keys.sign_key,
            checkpoints: RecipientCheckpoints::load_with_identities(&mut storage).unwrap(),
        },
        &InitialOrgPolicyInput {
            organization_id: OTHER_ORG,
            admin_group_id: ADMIN_GRP,
            member_group_id: MEMBER_GRP,
            group_heads: &heads,
            founder_projection: &projection,
            founder_target: &target,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    let request = &policy.request_json;
    let mut state = request["state"].clone();
    state["stateHash"] = json!(policy.head.state_hash);
    json!({
        "principalType": "organization",
        "principalId": OTHER_ORG,
        "currentPayload": request["encryptedPayload"],
        "currentProjection": request["projection"],
        "currentGrants": request["grants"],
        "previousStates": [],
        "currentMemberEnvelopes": {
            "principalType": "organization",
            "principalId": OTHER_ORG,
            "epoch": state["keyEpoch"],
            "stateHash": state["stateHash"],
            "envelopes": request["memberEnvelopes"],
        },
        "currentState": state,
    })
}

/// Bob made the folder in an organization that Alice has joined, and she changes it on
/// a new device. The organization's policy tells who founded it, which is read once.
#[test]
fn a_new_device_changes_a_folder_of_an_organization_that_somebody_else_founded() {
    for bob_founded_it in [true, false] {
        let mut groups = Groups::live();
        pin_identity(&groups.host, USER_ID, &groups.fx.alice);
        pin_identity(&groups.host, BOB_ID, &groups.fx.bob);
        let alice = live_actor(&groups.fx.alice, OTHER_ORG);
        let mut bob = live_actor(&groups.fx.bob, OTHER_ORG);
        BOB_ID.clone_into(&mut bob.author.signer_user_id);
        BOB_ID.clone_into(&mut bob.target.user_id);
        let (founder, keys) = if bob_founded_it {
            (&bob, &groups.fx.bob)
        } else {
            (&alice, &groups.fx.alice)
        };
        let policy = policy_founded_by(&groups, founder, keys);
        groups.container = container(&groups.host, CONTAINER_ID, None, None, &bob);
        let for_alice = ContainerShareRecipient::User {
            target: &alice.target,
            access_level: "admin",
        };
        let folder = groups.shared_to(&for_alice, &bob);
        let signer = |actor: &LiveActor, keys: &TestKeys| {
            json!({
                "userId": actor.author.signer_user_id,
                "deviceId": actor.author.signer_device_id,
                "keyFingerprint": keys.signing_fp,
                "publicKeyBase64": encode_canonical_base64(&keys.verify_key),
            })
        };
        let signers = [
            signer(&alice, &groups.fx.alice),
            signer(&bob, &groups.fx.bob),
        ];

        let change = json!({ "signerPublicKeys": signers, "claimToken": "0123456789abcdef" });
        let mut next = groups.ask_container("rekey", &folder, &change);
        let mut asked = Vec::new();
        while next["effects"] != json!([]) {
            let (id, _, url, _) = first_http(&next);
            let answer = if url.ends_with("/writer-projections/query") {
                served(&folder)
            } else if url.ends_with("/policy") {
                policy.clone()
            } else {
                asked.push(url);
                break;
            };
            asked.push(url);
            next = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
        }
        let of_the_policy = format!("/principals/organization/{OTHER_ORG}/policy");
        let reads = asked.iter().filter(|url| url.ends_with(&of_the_policy));
        assert_eq!(reads.count(), 1, "{asked:?}");
        let is_sent = asked.last().unwrap().ends_with("/rekey");
        assert_eq!(is_sent, bob_founded_it, "{asked:?} {next}");
        if !is_sent {
            let error = next["lastWorkflowResult"]["error"].as_str().unwrap();
            assert!(error.contains("not by the founder"), "{error}");
        }
    }
}

/// The device may have verified the group for another organization first. Then the
/// container that names it is not taken, and the change is not sent.
#[test]
fn a_group_change_gives_no_key_to_a_group_of_another_organization() {
    for (owner, is_sent) in [(ORG_ID, true), (BOB_ID, false)] {
        let mut shared = Shared::new();
        let container = served(&shared.projection);
        record_owner(&shared.groups.host, owner);
        let grant = json!({
            "groupId": MEMBER_GRP, "containerId": CONTAINER_ID, "accessLevel": "read",
        });
        let asked = shared.groups.ask("setGrant", &grant);
        let next = shared.serve(&container, &asked);
        if is_sent {
            let (_, _, url, _) = first_http(&next);
            assert!(url.ends_with("/policy-commit"), "{url}");
        } else {
            let error = next["lastWorkflowResult"]["error"].as_str().unwrap();
            let reason = format!("group {GROUP_ID} was not verified as one of");
            assert!(error.contains(&reason), "{error}");
            assert_eq!(next["effects"], json!([]));
        }
    }
}

impl Groups {
    /// Another device has added Bob and Alice to the group, and shared the container
    /// with it. Returns the container as the server answers a request for it.
    fn with_members_and_a_container(&mut self) -> Value {
        let _ = self.create();
        let _ = self.commit("addUserToGroup", &add_bob());
        let add_alice = self.fx.alice.as_new_member(USER_ID);
        let _ = self.commit("addUserToGroup", &add_alice);
        let (id, _, _, body) = first_http(&self.ask_for_grant());
        let refused = json!({ "error": "kept what it was sent", "code": "forbidden" });
        let _ = deliver_json(&self.host, &mut self.state, id, 403, &refused);
        for policy in ["groupPolicy", "organizationPolicy"] {
            cache_policy(&self.host, &body[policy]);
        }
        let directory = compute_authored_policy_head(&body["organizationPolicy"]);
        self.directory_hash = directory.unwrap().state_hash;
        let actor = live_actor(&self.fx.alice, ORG_ID);
        served(&self.shared_with(&cached_group(&self.host, GROUP_ID), &actor))
    }
}

/// When Alice leaves the group, it and its container get a new key each. The group's
/// goes only to the identity that its policy names for Bob, who stays, and the
/// container's only to a group of the organization. Neither check stands in for the
/// other.
#[test]
fn a_removal_checks_the_members_and_the_owner_of_the_group() {
    for (is_member_known, is_owner_known) in [(true, true), (false, true), (true, false)] {
        let mut groups = Groups::new();
        let container = groups.with_members_and_a_container();
        let before = cached_group(&groups.host, GROUP_ID);
        if !is_member_known {
            let another = encode_canonical_base64(&groups.fx.alice.encap_key);
            let sql = "UPDATE trusted_user_identity_pins SET encapsulation_public_key = ?1 \
                       WHERE user_id = ?2";
            record(&groups.host, sql, [&another, BOB_ID]);
        }
        if !is_owner_known {
            record_owner(&groups.host, BOB_ID);
        }

        let mut step = groups.ask("removeUserFromGroup", &json!({ "userId": USER_ID }));
        if is_member_known {
            let (id, _, url, _) = first_http(&step);
            assert!(url.ends_with("/writer-projections/query"), "{url}");
            step = deliver_json(&groups.host, &mut groups.state, id, 200, &container);
        }
        if is_member_known && is_owner_known {
            let (_, _, url, commit) = first_http(&step);
            assert!(url.ends_with("/policy-commit"), "{url}");
            let policy = &commit["groupPolicy"];
            assert_eq!(policy["state"]["keyEpoch"], before.key_epoch + 1);
            let envelopes = policy["memberEnvelopes"].as_array().unwrap();
            let given = envelopes.iter().map(|envelope| &envelope["userId"]);
            assert_eq!(given.collect::<Vec<_>>(), [BOB_ID]);
            let rewritten = policy["containerMutations"].as_array().unwrap();
            assert_eq!(rewritten.len(), 1);
            assert_eq!(rewritten[0]["body"]["eventType"], "container.rekey");
            continue;
        }
        let reason = if is_member_known {
            format!("group {GROUP_ID} was not verified as one of")
        } else {
            format!("the keys held for user {BOB_ID} are not the ones")
        };
        let error = step["lastWorkflowResult"]["error"].as_str().unwrap();
        assert!(error.contains(&reason), "{error}");
        assert_eq!(step["effects"], json!([]), "{step}");
    }
}
