//! A folder belongs to an organization that its maker founded or has joined.

use super::*;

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
