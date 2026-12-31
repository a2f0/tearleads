#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    save_current_principal_policy_bundle,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::derive_organization_metadata_container_system_slot;
use tearleads_engine::admin::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, MemberEncryptionTarget, PrincipalGrantEntry,
    PrincipalProjectionEntry, PrincipalSigner, build_initial_group_policy,
    build_initial_organization_policy, compute_authored_policy_head,
};
use tearleads_engine::admin::policy_types::SignedPrincipalPolicyOutput;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{
    ContainerMutationPlanHead, speculative_projection_from_rotation_plan,
};
use tearleads_engine::sync::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations,
    decode_container_writer_projections_batch,
};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;

use crate::auth::tests_remote_auth_ops::{deliver_json, first_http, setup_sync};
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::org::tests_remote_org_identities::live_actor;
use crate::org::tests_remote_org_mutations::{API, TestKeys, gen_keys};
use crate::remote::tests_remote_mutations_fixtures::build_share_ack;
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync_fixtures::{ContainerFixture, LiveActor};
use crate::test_host::NativeCallbackHost;

#[path = "tests_remote_org_group_checkpoints.rs"]
mod checkpoints;
#[path = "tests_remote_org_group_deleted_folders.rs"]
mod deleted_folders;
#[path = "tests_remote_org_group_names.rs"]
mod names;
#[path = "tests_remote_org_group_names_readers.rs"]
mod names_readers;
#[path = "tests_remote_org_group_rebuild.rs"]
mod rebuild;
#[path = "tests_remote_org_group_recipients.rs"]
mod recipients;
#[path = "tests_remote_org_rotation_transparency.rs"]
mod rotation_transparency;
pub(crate) use asking::known_organization;
use names::{FOLDER_ID, create, head_json};

pub(crate) const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";
const ADMIN_GRP: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const MEMBER_GRP: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const USER_ID: &str = "u-1";
const BOB_ID: &str = "44444444-4444-4444-8444-444444444444";
const CONTAINER_ID: &str = "55555555-5555-4555-8555-555555555555";
const NOW_ISO: &str = "2026-04-01T12:00:00.000Z";

#[path = "tests_remote_org_group_asking.rs"]
mod asking;

type GroupMember = (PrincipalProjectionEntry, MemberEncryptionTarget);

struct GroupFixture {
    members: SignedPrincipalPolicyOutput,
    alice: TestKeys,
    bob: TestKeys,
    admins: Value,
    directory: Value,
}

fn build_fixture(host: &NativeCallbackHost) -> GroupFixture {
    fixture_with(host, &[])
}

/// Bob's keys, with the devices that the server lists for him.
fn bobs_keys() -> TestKeys {
    let mut bob = gen_keys(0x91);
    bob.device_hash = bob.first_device(BOB_ID, bob.epoch_secret[0]).1;
    bob
}

/// `colleagues` are in Members beside Alice.
fn fixture_with(host: &NativeCallbackHost, colleagues: &[GroupMember]) -> GroupFixture {
    fixture_for(host, USER_ID, gen_keys(0x81), colleagues)
}

fn fixture_for(
    host: &NativeCallbackHost,
    founder_id: &str,
    alice: TestKeys,
    colleagues: &[GroupMember],
) -> GroupFixture {
    let bob = bobs_keys();
    let mut rng = HostRng::new(host);
    alice.verify_as(host, founder_id);
    bob.verify_as(host, BOB_ID);
    let mut storage = HostStoragePort::new(host);
    let signer = PrincipalSigner {
        user_id: founder_id,
        device_id: "root",
        signing_public_key: &alice.verify_key,
        signing_secret_key: &alice.sign_key,
        checkpoints: RecipientCheckpoints::load_with_identities(&mut storage).unwrap(),
    };
    let (alice_proj, alice_tgt) = alice.group_member(founder_id, "admin");
    let make_grp = |rng: &mut HostRng<'_, NativeCallbackHost>, gid: &str, grants: &[_]| {
        let colleagues = colleagues.iter().filter(|_| gid == MEMBER_GRP).cloned();
        let people = std::iter::once((alice_proj.clone(), alice_tgt.clone())).chain(colleagues);
        let (entries, targets): (Vec<_>, Vec<_>) = people.unzip();
        build_initial_group_policy(
            rng,
            &signer,
            &InitialGroupPolicyInput {
                group_id: gid,
                payload_ciphertext: "ct-sys",
                initial_projection: &entries,
                initial_member_targets: &targets,
                initial_grants: grants,
                external_authority: None,
                signed_at: NOW_ISO,
            },
        )
        .unwrap()
    };
    let names = PrincipalGrantEntry {
        container_id: FOLDER_ID.to_owned(),
        access_level: "admin".to_owned(),
    };
    // Registration lists it for Members too. Left out here, so that enrolling
    // somebody changes no container.
    let adm = make_grp(&mut rng, ADMIN_GRP, &[names]);
    let mem = make_grp(&mut rng, MEMBER_GRP, &[]);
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
    let _ = pin_principal_policy_owner(&mut storage, kind, id, ORG_ID).unwrap();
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

fn metadata_slot(organization_id: &str) -> String {
    derive_organization_metadata_container_system_slot(organization_id).unwrap()
}

/// A container of `actor`'s organization that only they hold a grant to.
fn container(
    host: &NativeCallbackHost,
    container_id: &str,
    parent: Option<(&str, &ContainerFixture)>,
    slot: Option<&str>,
    actor: &LiveActor,
) -> ContainerFixture {
    let organization_id = &actor.author.organization_id;
    let mut rng = HostRng::new(host);
    build_container_fixture_impl(
        &mut rng,
        organization_id,
        container_id,
        parent,
        slot,
        actor,
        None,
    )
}

/// Alice's organization, whose verified policies the engine has cached.
struct Groups {
    host: NativeCallbackHost,
    state: WasmEngineState,
    fx: GroupFixture,
    /// A container that only Alice holds a grant to, and the folder it is in, if any.
    container: ContainerFixture,
    home: Option<ContainerFixture>,
    /// The metadata container, whose key seals group names.
    folder: ContainerFixture,
}

impl Groups {
    fn new() -> Self {
        let (host, state) = setup_sync(true);
        let fx = build_fixture(&host);
        Self::with(host, state, fx)
    }

    fn with(host: NativeCallbackHost, state: WasmEngineState, fx: GroupFixture) -> Self {
        for policy in [&fx.admins, &fx.members.request_json, &fx.directory] {
            cache_policy(&host, policy);
        }
        let actor = live_actor(&fx.alice, ORG_ID);
        let container = container(&host, CONTAINER_ID, None, None, &actor);
        let folder = names::metadata_folder(&host, &actor, &[]);
        let mut groups = Self {
            host,
            state,
            fx,
            container,
            home: None,
            folder,
        };
        groups.know_everybody();
        groups
    }

    /// Asks for a change, and answers the engine when it reads the container.
    fn ask_for_grant(&mut self) -> Value {
        let (id, ..) = first_http(&self.ask("setGrant", &write_grant()));
        let answer = projection_batch(ORG_ID, &self.path());
        deliver_json(&self.host, &mut self.state, id, 200, &answer)
    }

    fn create(&mut self) -> Committed {
        self.commit("createGroup", &create(&[&self.folder]))
    }

    /// Commits a change that the server accepts.
    fn commit(&mut self, operation: &str, change: &Value) -> Committed {
        let asked = self.ask(operation, change);
        self.accept(&asked)
    }

    /// The server accepts the change that `asked` sends.
    fn accept(&mut self, asked: &Value) -> Committed {
        let (id, method, url, body) = first_http(asked);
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
            answer["group"] = json!({ "groupId": head.principal_id, "currentState": { "stateHash": head.state_hash } });
        }
        let done = deliver_json(&self.host, &mut self.state, id, 200, &answer);
        let data = done["lastWorkflowResult"]["data"].clone();
        assert_eq!(data["outcome"], "committed", "{done}");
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
    gen_keys(0x91).as_new_member(BOB_ID)
}

#[test]
fn group_changes_are_authored_from_the_cached_policies() {
    let mut groups = Groups::new();

    let created = groups.create();
    assert_eq!(created.method, "POST");
    let collection = format!("/organizations/{ORG_ID}/groups");
    assert!(created.url.ends_with(&collection), "{}", created.url);
    let policy = &created.body["initialGroupPolicy"];
    assert_eq!(created.data["groupHead"], head_json(policy));
    // Containers name a root signer by its key; policies do not.
    assert_eq!(policy["state"]["signerDeviceId"], "root");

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
        let _ = groups.create();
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

/// Asks to let the new group write to the container, up to the commit that
/// the engine sends: its request id, its body, and the container before it.
fn ask_for_grant(groups: &mut Groups) -> (u64, Value, Value) {
    let _ = groups.create();
    let (id, _, url, body) = first_http(&groups.ask_for_grant());
    assert!(url.ends_with("/policy-commit"), "{url}");
    (id, body, groups.container.bundle["state"].clone())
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

/// Applies a non-rotating share mutation head onto a raw test fixture projection.
pub(super) fn apply_share_to_fixture(
    previous_projection: &Value,
    head: &ContainerMutationPlanHead,
) -> Value {
    let leaf_kek = previous_projection["containerKeks"]
        .as_array()
        .unwrap()
        .last()
        .unwrap();
    let key_epoch = u32::try_from(leaf_kek["containerKeyEpoch"].as_u64().unwrap()).unwrap();
    let key_epoch_id = leaf_kek["containerKeyEpochId"].as_str().unwrap();
    let mut spec = speculative_projection_from_rotation_plan(
        tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(previous_projection),
        head,
        key_epoch,
        key_epoch_id,
        None,
    )
    .unwrap();
    if let Some(prev_kr) = &head.previous_keyring {
        let _ = spec["containerKeks"]
            .as_array_mut()
            .unwrap()
            .last_mut()
            .unwrap()
            .as_object_mut()
            .unwrap()
            .insert("keyring".to_owned(), prev_kr.clone());
    }
    spec
}

pub(super) fn share_container_fixture(
    host: &NativeCallbackHost,
    projection: &Value,
    recipient: &tearleads_engine::sync::mutations::ContainerShareRecipient<'_>,
    actor: &LiveActor,
    caller_keys: &tearleads_engine::sync::mutations::CallerUnwrapKeys,
    groups: &tearleads_core::canonical::StringMap<
        tearleads_engine::sync::mutations::GroupPrincipalPolicyRef,
    >,
) -> Value {
    let checkpoints = RecipientCheckpoints::load(&mut HostStoragePort::new(host)).unwrap();
    let plan = tearleads_engine::sync::mutations::build_container_share_plan(
        &tearleads_engine::blobs::PureRustBulkCrypto,
        &mut HostRng::new(host),
        &tearleads_engine::sync::mutations::ContainerSharePlanInput {
            projection: tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(
                projection,
            ),
            recipient,
            author: &actor.author,
            caller_keys,
            group_policies: groups,
            checkpoints: &checkpoints,
            known_keks: &tearleads_core::canonical::StringMap::new(),
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    apply_share_to_fixture(projection, &plan.head)
}
