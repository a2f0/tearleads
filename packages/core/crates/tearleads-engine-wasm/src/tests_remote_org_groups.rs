#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, MemberEncryptionTarget,
    PrincipalProjectionEntry, PrincipalSigner, build_initial_group_policy,
    build_initial_organization_policy, compute_authored_policy_head,
};
use tearleads_engine::admin::policy_types::SignedPrincipalPolicyOutput;
use tearleads_engine::sync::hex_lower;

use crate::host_bridge::HostRng;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::tests_remote_org_mutations::{TestKeys, gen_keys};

pub(crate) const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";
const GROUP_PRE_ID: &str = "33333333-3333-4333-8333-333333333333";
const ADMIN_GRP: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
pub(crate) const MEMBER_GRP: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const USER_ID: &str = "u-1";
const BOB_ID: &str = "44444444-4444-4444-8444-444444444444";
const NOW_ISO: &str = "2026-04-01T12:00:00.000Z";

pub(crate) struct GroupFixture {
    pub(crate) members: SignedPrincipalPolicyOutput,
    pub(crate) alice: TestKeys,
    bob: TestKeys,
    org_policy: Value,
    org_receipt: Value,
    alice_proj: PrincipalProjectionEntry,
    alice_tgt: MemberEncryptionTarget,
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
    let alice_proj = PrincipalProjectionEntry {
        user_id: USER_ID.to_owned(),
        role: "admin".to_owned(),
        identity_bundle_fingerprint: hex_lower(&sha256_bytes(USER_ID.as_bytes())),
    };
    let alice_tgt = MemberEncryptionTarget {
        user_id: USER_ID.to_owned(),
        user_device_state_hash: alice.device_hash.clone(),
        user_key_epoch: 1,
        public_key: alice.encap_key.clone(),
    };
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
    let org = build_initial_organization_policy(
        &mut rng,
        &signer,
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: ADMIN_GRP,
            member_group_id: MEMBER_GRP,
            group_heads: &[adm.head, mem.head.clone()],
            founder_projection: &alice_proj,
            founder_target: &alice_tgt,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    let org_receipt = json!({
        "createdAt": NOW_ISO,
        "head": org.head.to_json(),
        "containerMutations": [],
    });
    GroupFixture {
        members: mem,
        alice,
        bob,
        org_policy: org.request_json,
        org_receipt,
        alice_proj,
        alice_tgt,
    }
}

fn base_journal(alice: &TestKeys, gid: &str) -> Value {
    json!({
        "identityTrustDomain": "https://api.tearleads.test",
        "organizationId": ORG_ID,
        "userId": USER_ID,
        "signingFingerprint": alice.signing_fp,
        "principalType": "group",
        "principalId": gid,
        "groupId": gid,
        "signingPublicKeyBase64": encode_canonical_base64(&alice.verify_key),
        "signingSecretKeyBase64": encode_canonical_base64(&alice.sign_key),
    })
}

fn signer_json(alice: &TestKeys) -> Value {
    json!({
        "userId": USER_ID,
        "deviceId": "root",
        "signingPublicKeyBase64": encode_canonical_base64(&alice.verify_key),
        "signingSecretKeyBase64": encode_canonical_base64(&alice.sign_key),
    })
}

fn snapshot_json(policy: &Value, head: &Value) -> Value {
    json!({
        "head": head,
        "encapsulationPublicKey": policy["state"]["encapsulationPublicKey"],
        "payloadCiphertext": policy["encryptedPayload"]["ciphertext"],
        "projection": policy["projection"],
        "grants": policy["grants"],
        "memberEnvelopes": policy["memberEnvelopes"],
    })
}

fn step_create_authored(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    fx: &GroupFixture,
) -> Value {
    let mut params = base_journal(&fx.alice, GROUP_ID);
    let m = params.as_object_mut().unwrap();
    m.insert("operation".to_owned(), json!("createGroup"));
    m.insert("name".to_owned(), json!("Engineering"));
    m.insert("payloadCiphertext".to_owned(), json!("ct-eng"));
    m.insert(
        "initialProjection".to_owned(),
        json!([{ "userId": USER_ID, "role": "admin", "identityBundleFingerprint": fx.alice_proj.identity_bundle_fingerprint }]),
    );
    m.insert(
        "initialMemberTargets".to_owned(),
        json!([{ "userId": USER_ID, "userDeviceStateHash": fx.alice.device_hash, "userKeyEpoch": 1, "publicKeyBase64": encode_canonical_base64(&fx.alice.encap_key) }]),
    );
    m.insert("organizationPolicy".to_owned(), fx.org_policy.clone());
    m.insert("signer".to_owned(), signer_json(&fx.alice));
    let res = call_ok(host, state, "remoteOrgWorkflow", &params);
    let (id, method, url, body) = first_http(&res);
    assert_eq!(method, "POST");
    assert!(url.ends_with(&format!("/organizations/{ORG_ID}/groups")));
    let policy_v1 = body["initialGroupPolicy"].clone();
    let head_v1 = compute_authored_policy_head(&policy_v1).unwrap();
    let done = deliver_json(
        host,
        state,
        id,
        200,
        &json!({
            "group": { "groupId": GROUP_ID, "currentState": { "stateHash": head_v1.state_hash } },
            "organizationPolicy": fx.org_receipt,
        }),
    );
    assert_eq!(done["lastWorkflowResult"]["data"]["outcome"], "committed");
    policy_v1
}

fn step_add_and_remove_members(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    fx: &GroupFixture,
    policy_v1: &Value,
) {
    let head_v1 = compute_authored_policy_head(policy_v1).unwrap();
    let bob_bundle = hex_lower(&sha256_bytes(BOB_ID.as_bytes()));
    let mut add_p = base_journal(&fx.alice, GROUP_ID);
    let am = add_p.as_object_mut().unwrap();
    am.insert("operation".to_owned(), json!("addUserToGroup"));
    am.insert(
        "current".to_owned(),
        snapshot_json(policy_v1, &head_v1.to_json()),
    );
    am.insert(
        "targetMember".to_owned(),
        json!({ "userId": BOB_ID, "role": "member", "identityBundleFingerprint": bob_bundle }),
    );
    am.insert(
        "targetEncryption".to_owned(),
        json!({ "userId": BOB_ID, "userDeviceStateHash": fx.bob.device_hash, "userKeyEpoch": 1, "publicKeyBase64": encode_canonical_base64(&fx.bob.encap_key) }),
    );
    am.insert(
        "currentMemberTargets".to_owned(),
        json!([{ "userId": USER_ID, "userDeviceStateHash": fx.alice.device_hash, "userKeyEpoch": 1, "publicKeyBase64": encode_canonical_base64(&fx.alice.encap_key) }]),
    );
    am.insert(
        "signerEncryptionSecretKeyBase64".to_owned(),
        json!(encode_canonical_base64(&fx.alice.decap_key)),
    );
    am.insert("organizationPolicy".to_owned(), fx.org_policy.clone());
    am.insert("signer".to_owned(), signer_json(&fx.alice));
    let add = call_ok(host, state, "remoteOrgWorkflow", &add_p);
    let (add_id, add_m, add_u, add_body) = first_http(&add);
    assert_eq!(add_m, "PUT");
    assert!(add_u.ends_with(&format!(
        "/organizations/{ORG_ID}/groups/{GROUP_ID}/policy-commit"
    )));
    let v2_pol = add_body["groupPolicy"].clone();
    let v2_head = compute_authored_policy_head(&v2_pol).unwrap();
    let add_done = deliver_json(
        host,
        state,
        add_id,
        200,
        &json!({
            "groupPolicy": { "createdAt": NOW_ISO, "head": v2_head.to_json(), "containerMutations": [] },
            "organizationPolicy": fx.org_receipt,
        }),
    );
    assert_eq!(
        add_done["lastWorkflowResult"]["data"]["outcome"],
        "committed"
    );

    let mut rm_p = base_journal(&fx.alice, GROUP_ID);
    let rm = rm_p.as_object_mut().unwrap();
    rm.insert("operation".to_owned(), json!("removeUserFromGroup"));
    rm.insert(
        "current".to_owned(),
        snapshot_json(&v2_pol, &v2_head.to_json()),
    );
    rm.insert("removedUserId".to_owned(), json!(BOB_ID));
    rm.insert(
        "remainingMemberTargets".to_owned(),
        json!([{ "userId": USER_ID, "userDeviceStateHash": fx.alice.device_hash, "userKeyEpoch": 1, "publicKeyBase64": encode_canonical_base64(&fx.alice.encap_key) }]),
    );
    rm.insert("organizationPolicy".to_owned(), fx.org_policy.clone());
    rm.insert("signer".to_owned(), signer_json(&fx.alice));
    let rem = call_ok(host, state, "remoteOrgWorkflow", &rm_p);
    let (rm_id, rm_m, _, rm_body) = first_http(&rem);
    assert_eq!(rm_m, "PUT");
    let v3_head = compute_authored_policy_head(&rm_body["groupPolicy"]).unwrap();
    let rm_done = deliver_json(
        host,
        state,
        rm_id,
        200,
        &json!({
            "groupPolicy": { "createdAt": NOW_ISO, "head": v3_head.to_json(), "containerMutations": [] },
            "organizationPolicy": fx.org_receipt,
        }),
    );
    assert_eq!(
        rm_done["lastWorkflowResult"]["data"]["outcome"],
        "committed"
    );
}

#[test]
fn remote_org_group_journal_authored_and_preauthored_mutations() {
    let (host, mut state) = setup_sync(true);
    let fx = build_fixture(&host);

    let policy_v1 = step_create_authored(&host, &mut state, &fx);
    step_add_and_remove_members(&host, &mut state, &fx, &policy_v1);

    let mut rng = HostRng::new(&host);
    let signer = PrincipalSigner {
        user_id: USER_ID,
        device_id: "root",
        signing_public_key: &fx.alice.verify_key,
        signing_secret_key: &fx.alice.sign_key,
    };
    let pre_grp = build_initial_group_policy(
        &mut rng,
        &signer,
        &InitialGroupPolicyInput {
            group_id: GROUP_PRE_ID,
            payload_ciphertext: "ct-pre",
            initial_projection: std::slice::from_ref(&fx.alice_proj),
            initial_member_targets: std::slice::from_ref(&fx.alice_tgt),
            initial_grants: &[],
            external_authority: None,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    let mut pre_p = base_journal(&fx.alice, GROUP_PRE_ID);
    pre_p
        .as_object_mut()
        .unwrap()
        .insert("operation".to_owned(), json!("createGroup"));
    pre_p.as_object_mut().unwrap().insert(
        "request".to_owned(),
        json!({
            "groupId": GROUP_PRE_ID,
            "name": "PreAuthored",
            "initialGroupPolicy": pre_grp.request_json,
            "organizationPolicy": fx.org_policy,
        }),
    );
    let pre = call_ok(&host, &mut state, "remoteOrgWorkflow", &pre_p);
    let (pre_id, pre_m, _, _) = first_http(&pre);
    assert_eq!(pre_m, "POST");
    let pre_done = deliver_json(
        &host,
        &mut state,
        pre_id,
        200,
        &json!({
            "group": { "groupId": GROUP_PRE_ID, "currentState": { "stateHash": pre_grp.head.state_hash } },
            "organizationPolicy": fx.org_receipt,
        }),
    );
    assert_eq!(
        pre_done["lastWorkflowResult"]["data"]["outcome"],
        "committed"
    );

    let mut del_p = base_journal(&fx.alice, GROUP_PRE_ID);
    del_p
        .as_object_mut()
        .unwrap()
        .insert("operation".to_owned(), json!("deleteGroup"));
    del_p.as_object_mut().unwrap().insert(
        "request".to_owned(),
        json!({ "organizationPolicy": fx.org_policy }),
    );
    let del = call_ok(&host, &mut state, "remoteOrgWorkflow", &del_p);
    let (del_id, del_m, del_u, _) = first_http(&del);
    assert_eq!(del_m, "DELETE");
    assert!(del_u.ends_with(&format!("/organizations/{ORG_ID}/groups/{GROUP_PRE_ID}")));
    let del_done = deliver_json(
        &host,
        &mut state,
        del_id,
        200,
        &json!({
            "deleted": true,
            "groupId": GROUP_PRE_ID,
            "organizationId": ORG_ID,
            "organizationPolicy": fx.org_receipt,
        }),
    );
    assert_eq!(
        del_done["lastWorkflowResult"]["data"]["outcome"],
        "committed"
    );
}
