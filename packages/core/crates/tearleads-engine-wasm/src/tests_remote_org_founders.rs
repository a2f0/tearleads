//! A folder belongs to an organization that its maker founded or has joined.

use tearleads_client::repos::incidents::list_security_incidents;

use super::*;
use crate::tests_live_sync_fixtures::find_http_effect;

#[path = "tests_remote_org_leave.rs"]
mod leave;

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

/// Alice's device, and a folder that is new on it. Bob made the folder in
/// [`OTHER_ORG`] and gave her access to it.
struct Colleague {
    groups: Groups,
    folder: Value,
    policy: Value,
    /// Who signs a change of the folder, and for whom.
    change: Value,
}

impl Colleague {
    fn new(bob_founded_it: bool) -> Self {
        let mut groups = Groups::signed_out();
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
        let folder = create(&[&groups.container])["metadataProjection"].clone();
        let folder = groups.share(&folder, &for_alice, &StringMap::new(), &bob);
        let signers = [(&alice, &groups.fx.alice), (&bob, &groups.fx.bob)].map(|(actor, keys)| {
            json!({
                "userId": actor.author.signer_user_id,
                "deviceId": actor.author.signer_device_id,
                "keyFingerprint": keys.signing_fp,
                "publicKeyBase64": encode_canonical_base64(&keys.verify_key),
            })
        });
        let change = json!({
            "author": alice.credentials_json("seed")["author"],
            "signerPublicKeys": signers,
            "claimToken": "0123456789abcdef",
            "recipient": { "kind": "user", "userId": BOB_ID, "accessLevel": "write" },
        });
        Self {
            groups,
            folder,
            policy,
            change,
        }
    }

    /// Asks for `operation` and answers what is read for it. Returns all requests up
    /// to the first that is no such read, and what the engine said last.
    fn ask(&mut self, operation: &str) -> (Vec<String>, Value) {
        let mut next = self
            .groups
            .ask_container(operation, &self.folder, &self.change);
        let mut asked = Vec::new();
        while let Some((id, _, url, _)) = find_http_effect(&next) {
            let answer = if url.ends_with("/writer-projections/query") {
                served(&self.folder)
            } else if url.ends_with("/policy") {
                self.policy.clone()
            } else {
                asked.push(url);
                break;
            };
            asked.push(url);
            next = deliver_json(&self.groups.host, &mut self.groups.state, id, 200, &answer);
        }
        (asked, next)
    }
}

/// The organization's policy tells who founded it, which is read once.
#[test]
fn a_new_device_changes_a_folder_of_an_organization_that_somebody_else_founded() {
    for bob_founded_it in [true, false] {
        let mut colleague = Colleague::new(bob_founded_it);
        colleague.groups.install_credentials();

        let (asked, next) = colleague.ask("share");
        let of_the_policy = format!("/principals/organization/{OTHER_ORG}/policy");
        let reads = asked.iter().filter(|url| url.ends_with(&of_the_policy));
        assert_eq!(reads.count(), 1, "{asked:?}");
        let is_sent = asked.last().unwrap().ends_with("/share");
        assert_eq!(is_sent, bob_founded_it, "{asked:?} {next}");
        if !is_sent {
            let error = next["lastWorkflowResult"]["error"].as_str().unwrap();
            assert!(error.contains("not by the founder"), "{error}");
        }
    }
}

/// Nothing can be read before live sync has started. The refusal is no incident, and
/// the same share goes out afterwards.
#[test]
fn a_share_of_a_folder_that_is_new_here_waits_for_live_sync() {
    let mut colleague = Colleague::new(true);
    let (asked, refused) = colleague.ask("share");
    assert!(asked.is_empty(), "{asked:?}");
    let error = refused["lastWorkflowResult"]["error"].as_str().unwrap();
    assert!(error.contains("installed sync credentials"), "{error}");
    let mut storage = HostStoragePort::new(&colleague.groups.host);
    assert_eq!(list_security_incidents(&mut storage, 10).unwrap().len(), 0);

    colleague.groups.install_credentials();
    let (asked, next) = colleague.ask("share");
    let is_sent = asked.last().is_some_and(|url| url.ends_with("/share"));
    assert!(is_sent, "{asked:?} {next}");
}
