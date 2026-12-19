#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    save_current_principal_policy_bundle,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::group_metadata::{GroupMetadataKey, decrypt_group_metadata};
use tearleads_engine::admin::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, PrincipalSigner, build_initial_group_policy,
    build_initial_organization_policy, compute_authored_policy_head,
};
use tearleads_engine::admin::policy_types::SignedPrincipalPolicyOutput;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{ContainerMutationAuthor, UserEncryptionTarget};
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;
use zeroize::Zeroizing;

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync_fixtures::{ContainerFixture, LiveActor, build_container_fixture};
use crate::tests_proto_sync_unwrap::{
    CONTAINER_ID as KEK_CONTAINER_ID, KekFixture, build_kek_fixture,
};
use crate::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::tests_remote_mutations_fixtures::build_share_ack;
use crate::tests_remote_org_mutations::{TestKeys, gen_keys};

pub(crate) const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";
const ADMIN_GRP: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
pub(crate) const MEMBER_GRP: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const USER_ID: &str = "u-1";
const BOB_ID: &str = "44444444-4444-4444-8444-444444444444";
const CONTAINER_ID: &str = "55555555-5555-4555-8555-555555555555";
const NOW_ISO: &str = "2026-04-01T12:00:00.000Z";

pub(crate) struct GroupFixture {
    pub(crate) members: SignedPrincipalPolicyOutput,
    pub(crate) alice: TestKeys,
    bob: TestKeys,
    admins: Value,
    directory: Value,
}

pub(crate) fn build_fixture(host: &NativeCallbackHost) -> GroupFixture {
    let alice = gen_keys(0x81);
    let bob = gen_keys(0x91);
    let mut rng = HostRng::new(host);
    let signer = PrincipalSigner {
        user_id: USER_ID,
        device_id: "root",
        signing_public_key: &alice.verify_key,
        signing_secret_key: &alice.sign_key,
    };
    let (alice_proj, alice_tgt) = alice.group_member(USER_ID, "admin");
    let make_grp = |rng: &mut HostRng<'_, NativeCallbackHost>, gid: &str| {
        build_initial_group_policy(
            rng,
            &signer,
            &InitialGroupPolicyInput {
                group_id: gid,
                payload_ciphertext: "ct-sys",
                initial_projection: std::slice::from_ref(&alice_proj),
                initial_member_targets: std::slice::from_ref(&alice_tgt),
                initial_grants: &[],
                external_authority: None,
                signed_at: NOW_ISO,
            },
        )
        .unwrap()
    };
    let adm = make_grp(&mut rng, ADMIN_GRP);
    let mem = make_grp(&mut rng, MEMBER_GRP);
    let group_heads = [&adm, &mem].map(|group| group.head.clone());
    let org = build_initial_organization_policy(
        &mut rng,
        &signer,
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: ADMIN_GRP,
            member_group_id: MEMBER_GRP,
            group_heads: &group_heads,
            founder_projection: &alice_proj,
            founder_target: &alice_tgt,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    GroupFixture {
        members: mem,
        alice,
        bob,
        admins: adm.request_json,
        directory: org.request_json,
    }
}

/// Makes `policy` current in the cache, as verifying its history does.
pub(crate) fn cache_policy(host: &NativeCallbackHost, policy: &Value) {
    let head = compute_authored_policy_head(policy).unwrap();
    let mut storage = HostStoragePort::new(host);
    let (kind, id) = (head.principal_type.as_str(), head.principal_id.as_str());
    let parse = |raw: &str| serde_json::from_str::<Value>(raw).unwrap();
    let mut previous = json!([]);
    if let Some(held) = get_current_principal_policy_bundle(&mut storage, kind, id).unwrap() {
        previous = parse(&held.previous_states_json);
        previous.as_array_mut().unwrap().push(json!({
            "state": parse(&held.current_state_json),
            "projection": parse(&held.current_projection_json),
            "grants": parse(&held.current_grants_json),
        }));
    }
    let mut state = policy["state"].clone();
    state["stateHash"] = json!(head.state_hash);
    let version = i64::try_from(head.version).unwrap();
    let text = |field: &str| policy[field].to_string();
    let bundle = PrincipalPolicyBundle {
        principal_type: head.principal_type,
        principal_id: head.principal_id,
        state_hash: head.state_hash,
        is_current: true,
        identity_bundle_format: 1,
        current_state_json: state.to_string(),
        current_payload_json: text("encryptedPayload"),
        current_projection_json: text("projection"),
        current_grants_json: text("grants"),
        current_member_envelopes_json: text("memberEnvelopes"),
        previous_states_json: previous.to_string(),
        updated_at: NOW_ISO.to_owned(),
    };
    let saved =
        save_current_principal_policy_bundle(&mut storage, &bundle, version, None, None, &[]);
    assert!(saved.unwrap());
}

/// The server's receipt for one committed policy.
fn receipt(policy: &Value) -> Value {
    json!({
        "createdAt": NOW_ISO,
        "head": compute_authored_policy_head(policy).unwrap().to_json(),
        "containerMutations": [],
    })
}

fn target_json(user_id: &str, keys: &TestKeys) -> Value {
    json!({
        "userId": user_id,
        "userDeviceStateHash": keys.device_hash,
        "userKeyEpoch": 1,
        "publicKeyBase64": encode_canonical_base64(&keys.encap_key),
        "keyFingerprint": hex_lower(&sha256_bytes(&keys.encap_key)),
    })
}

/// Alice's organization, whose verified policies the engine has cached.
struct Groups {
    host: NativeCallbackHost,
    state: WasmEngineState,
    fx: GroupFixture,
    directory_hash: String,
    /// The metadata container, whose key seals group names.
    container: KekFixture,
}

impl Groups {
    fn new() -> Self {
        let (host, state) = setup_sync(true);
        let fx = build_fixture(&host);
        for policy in [&fx.admins, &fx.members.request_json, &fx.directory] {
            cache_policy(&host, policy);
        }
        let directory_hash = compute_authored_policy_head(&fx.directory)
            .unwrap()
            .state_hash;
        let container = build_kek_fixture(&host).unwrap();
        Self {
            host,
            state,
            fx,
            directory_hash,
            container,
        }
    }

    fn ask(&mut self, operation: &str, change: &Value) -> Value {
        let alice = &self.fx.alice;
        let encryption_key = hex_lower(&sha256_bytes(&alice.encap_key));
        let mut params = json!({
            "operation": operation,
            "identityTrustDomain": "https://api.tearleads.test",
            "organizationId": ORG_ID,
            "userId": USER_ID,
            "signingFingerprint": alice.signing_fp,
            "groupId": GROUP_ID,
            "organizationStateHash": self.directory_hash,
            "author": {
                "organizationId": ORG_ID,
                "signerUserId": USER_ID,
                "signerDeviceId": format!("signing-key:{}", alice.signing_fp),
                "signerPublicKeyBase64": encode_canonical_base64(&alice.verify_key),
                "signerSecretKeyBase64": encode_canonical_base64(&alice.sign_key),
            },
            "callerKeys": { "userSecretKeysByFingerprint": {
                encryption_key: encode_canonical_base64(&alice.decap_key),
                self.container.user_fp.as_str(): encode_canonical_base64(&self.container.user_sk),
            } },
            "userTargets": [target_json(USER_ID, alice), target_json(BOB_ID, &self.fx.bob)],
            "signerPublicKeys": [{
                "userId": USER_ID,
                "deviceId": format!("signing-key:{}", alice.signing_fp),
                "keyFingerprint": alice.signing_fp,
                "publicKeyBase64": encode_canonical_base64(&alice.verify_key),
            }],
        });
        // The scope names its user apart from the user that changes.
        params["scope"] = params.clone();
        for (field, value) in change.as_object().unwrap() {
            params[field] = value.clone();
        }
        call_ok(&self.host, &mut self.state, "remoteOrgWorkflow", &params)
    }

    fn create(&self) -> Value {
        json!({
            "name": " Family Care ",
            "metadataProjection": self.container.projection,
        })
    }

    /// Commits a change that the server accepts.
    fn commit(&mut self, operation: &str, change: &Value) -> Committed {
        let (id, method, url, body) = first_http(&self.ask(operation, change));
        let mut answer = json!({ "organizationPolicy": receipt(&body["organizationPolicy"]) });
        for name in ["memberPolicy", "groupPolicy"] {
            if body[name].is_object() {
                answer[name] = receipt(&body[name]);
            }
        }
        if method == "DELETE" {
            answer["deleted"] = json!(true);
            answer["groupId"] = json!(GROUP_ID);
            answer["organizationId"] = json!(ORG_ID);
        }
        if body["initialGroupPolicy"].is_object() {
            let head = compute_authored_policy_head(&body["initialGroupPolicy"]).unwrap();
            answer["group"] =
                json!({ "groupId": GROUP_ID, "currentState": { "stateHash": head.state_hash } });
        }
        let done = deliver_json(&self.host, &mut self.state, id, 200, &answer);
        let data = done["lastWorkflowResult"]["data"].clone();
        assert_eq!(data["outcome"], "committed", "{done}");
        // The page reloads the directory before its next change.
        cache_policy(&self.host, &body["organizationPolicy"]);
        self.directory_hash = compute_authored_policy_head(&body["organizationPolicy"])
            .unwrap()
            .state_hash;
        Committed {
            method,
            url,
            body,
            data,
        }
    }
}

struct Committed {
    method: String,
    url: String,
    body: Value,
    data: Value,
}

fn add_bob() -> Value {
    json!({
        "userId": BOB_ID,
        "identityBundleFingerprint": hex_lower(&sha256_bytes(BOB_ID.as_bytes())),
    })
}

#[test]
fn group_changes_are_authored_from_the_cached_policies() {
    let mut groups = Groups::new();

    let created = groups.commit("createGroup", &groups.create());
    let container = &groups.container;
    assert_eq!(created.method, "POST");
    let collection = format!("/organizations/{ORG_ID}/groups");
    assert!(created.url.ends_with(&collection), "{}", created.url);
    let policy = &created.body["initialGroupPolicy"];
    let name = decrypt_group_metadata(
        &PureRustBulkCrypto,
        &GroupMetadataKey {
            organization_id: ORG_ID,
            container_id: KEK_CONTAINER_ID,
            container_key_epoch_id: &container.epoch_id,
            key_material: &container.kek,
        },
        GROUP_ID,
        policy["encryptedPayload"]["ciphertext"].as_str().unwrap(),
    );
    assert_eq!(name.unwrap(), "Family Care");
    assert_eq!(created.data["groupHead"], head_json(policy));
    // Containers name a root signer by its key; policies do not.
    assert_eq!(policy["state"]["signerDeviceId"], "root");
    // The server stores the group's name encrypted and must not see it.
    let mut sent: Vec<&String> = created.body.as_object().unwrap().keys().collect();
    sent.sort();
    assert_eq!(
        sent,
        ["groupId", "initialGroupPolicy", "organizationPolicy"]
    );

    let added = groups.commit("addUserToGroup", &add_bob());
    assert_eq!(added.method, "PUT");
    let commit_url = format!("{collection}/{GROUP_ID}/policy-commit");
    assert!(added.url.ends_with(&commit_url), "{}", added.url);
    for name in ["memberPolicy", "groupPolicy"] {
        let projection = added.body[name]["projection"].as_array().unwrap();
        assert!(projection.iter().any(|m| m["userId"] == BOB_ID), "{name}");
    }
    assert_eq!(
        added.data["groupHead"],
        head_json(&added.body["groupPolicy"])
    );

    let removed = groups.commit("removeUserFromGroup", &json!({ "userId": BOB_ID }));
    let before = &added.body["groupPolicy"]["state"];
    let after = &removed.body["groupPolicy"]["state"];
    assert_eq!(after["version"], before["version"].as_u64().unwrap() + 1);
    assert_eq!(after["keyEpoch"], before["keyEpoch"].as_u64().unwrap() + 1);

    let deleted = groups.commit("deleteGroup", &json!({}));
    assert_eq!(deleted.method, "DELETE");
    let group_url = format!("{collection}/{GROUP_ID}");
    assert!(deleted.url.ends_with(&group_url), "{}", deleted.url);
    assert_eq!(deleted.data["groupHead"], Value::Null);
}

#[test]
fn a_name_is_not_sealed_for_the_readers_of_another_organization() {
    let mut groups = Groups::new();
    let mut change = groups.create();
    change["metadataProjection"]["organizationId"] = json!("other-org");
    let refused = groups.ask("createGroup", &change);
    let error = refused["lastWorkflowResult"]["error"].as_str().unwrap();
    assert!(error.contains("scope does not match"), "{refused}");
}

fn head_json(policy: &Value) -> Value {
    compute_authored_policy_head(policy).unwrap().to_json()
}

#[test]
fn a_refused_group_change_leaves_the_cached_policies_alone() {
    let cached = |groups: &Groups| {
        let mut storage = HostStoragePort::new(&groups.host);
        get_current_principal_policy_bundle(&mut storage, "group", GROUP_ID)
            .unwrap()
            .unwrap()
            .state_hash
    };
    for (status, outcome) in [(409, "initial_refusal"), (503, "outcome_unknown")] {
        let mut groups = Groups::new();
        let _ = groups.commit("createGroup", &groups.create());
        let before = cached(&groups);
        let (id, ..) = first_http(&groups.ask("addUserToGroup", &add_bob()));
        let refusal = json!({ "error": "no", "code": "principal_policy_conflict" });
        let done = deliver_json(&groups.host, &mut groups.state, id, status, &refusal);
        let data = &done["lastWorkflowResult"]["data"];
        assert_eq!(data["outcome"], outcome, "{done}");
        assert_eq!(data["groupId"], GROUP_ID);
        assert_eq!(cached(&groups), before);
    }
}

/// A container only Alice holds a grant to.
fn alices_container(groups: &Groups) -> ContainerFixture {
    let alice = &groups.fx.alice;
    let actor = LiveActor {
        author: ContainerMutationAuthor {
            organization_id: ORG_ID.to_owned(),
            signer_user_id: USER_ID.to_owned(),
            signer_device_id: format!("signing-key:{}", alice.signing_fp),
            signer_public_key: alice.verify_key.clone(),
            signer_secret_key: Zeroizing::new(alice.sign_key.clone()),
        },
        target: UserEncryptionTarget {
            user_id: USER_ID.to_owned(),
            user_device_state_hash: alice.device_hash.clone(),
            user_key_epoch: 1,
            key_fingerprint: hex_lower(&sha256_bytes(&alice.encap_key)),
            public_key: alice.encap_key.clone(),
        },
        kem_sk: Zeroizing::new(alice.decap_key.clone()),
        signer_fp: alice.signing_fp.clone(),
    };
    let mut rng = HostRng::new(&groups.host);
    build_container_fixture(&mut rng, ORG_ID, CONTAINER_ID, &actor)
}

/// Asks to let the new group write to Alice's container, up to the commit that
/// the engine sends: its request id, its body, and the container before it.
fn ask_for_grant(groups: &mut Groups) -> (u64, Value, Value) {
    let _ = groups.commit("createGroup", &groups.create());
    let container = alices_container(groups);
    let mut bundles = serde_json::Map::new();
    let _ = bundles.insert(
        container.manifest_hash.clone(),
        to_served_access_manifest_bundle(&container.bundle).unwrap(),
    );
    let projection = json!({
        "bundles": bundles,
        "omittedBundles": [],
        "policyEvidenceByOrganization": { ORG_ID: { "organizationPayloads": [] } },
        "results": [{ "containerId": CONTAINER_ID, "projection": container.proj_wire }],
    });
    let (id, ..) = first_http(&groups.ask("setGrant", &write_grant()));
    let asked = deliver_json(&groups.host, &mut groups.state, id, 200, &projection);
    let (id, _, url, body) = first_http(&asked);
    assert!(url.ends_with("/policy-commit"), "{url}");
    (id, body, container.bundle["state"].clone())
}

fn write_grant() -> Value {
    json!({ "containerId": CONTAINER_ID, "accessLevel": "write" })
}

/// Answers a grant with the containers the server says it rewrote.
fn answer_grant(groups: &mut Groups, id: u64, body: &Value, rewritten: &Value) -> Value {
    let mut group = receipt(&body["groupPolicy"]);
    group["containerMutations"] = rewritten.clone();
    let answer = json!({
        "groupPolicy": group,
        "organizationPolicy": receipt(&body["organizationPolicy"]),
    });
    let done = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
    done["lastWorkflowResult"].clone()
}

#[test]
fn a_grant_rewrites_its_container_in_the_same_commit() {
    let mut groups = Groups::new();
    let (id, body, before) = ask_for_grant(&mut groups);
    let policy = &body["groupPolicy"];
    assert_eq!(policy["grants"], json!([write_grant()]));
    let rewritten = policy["containerMutations"].as_array().unwrap();
    assert_eq!(rewritten.len(), 1);
    // The container admits the group as this commit leaves it.
    let head = &rewritten[0]["body"]["referencedPrincipalHead"];
    assert_eq!(head, &head_json(policy));

    let ack = build_share_ack(&rewritten[0], &before);
    let result = answer_grant(&mut groups, id, &body, &json!([ack]));
    assert_eq!(result["data"]["outcome"], "committed", "{result}");
    assert_eq!(result["data"]["groupHead"], head_json(policy));
}

#[test]
fn a_grant_needs_the_server_to_acknowledge_its_container() {
    let mut groups = Groups::new();
    let (id, body, _) = ask_for_grant(&mut groups);
    let result = answer_grant(&mut groups, id, &body, &json!([]));
    assert_eq!(result["ok"], false, "{result}");
    let error = result["error"].as_str().unwrap();
    assert!(error.contains("0 acks"), "{error}");

    let mut groups = Groups::new();
    let (id, body, before) = ask_for_grant(&mut groups);
    let mut ack = build_share_ack(&body["groupPolicy"]["containerMutations"][0], &before);
    ack["manifestHead"]["manifestHash"] = json!("a".repeat(64));
    let result = answer_grant(&mut groups, id, &body, &json!([ack]));
    assert_eq!(result["ok"], false, "{result}");
    let error = result["error"].as_str().unwrap();
    assert!(error.contains("manifest head mismatch"), "{error}");
}

#[test]
fn a_group_change_needs_the_directory_it_was_asked_for() {
    let mut groups = Groups::new();
    groups.directory_hash = "a".repeat(64);
    let refused = groups.ask("createGroup", &groups.create());
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
    assert_eq!(refused["effects"], json!([]), "{refused}");
}
