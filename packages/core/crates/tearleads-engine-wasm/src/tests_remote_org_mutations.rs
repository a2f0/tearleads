#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::org_ops::{
    OrganizationProvisioningAttempt, load_or_save_org_provisioning_attempt,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::admin::org_replacement::{
    OrganizationReplacementAuthorization, sign_organization_replacement_authorization,
};
use tearleads_engine::admin::policy_mutations::{
    AddGroupMemberInput, CurrentPrincipalPolicySnapshot, GroupPolicyUpdateContext,
    InitialGroupPolicyInput, MemberEncryptionTarget, PrincipalMemberEnvelope,
    PrincipalProjectionEntry, PrincipalSigner, build_add_group_member_policy,
    build_initial_group_policy, build_projection_member,
};
use tearleads_engine::admin::policy_types::SignedPrincipalPolicyOutput;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::tests_remote_auth_ops::{call_ok, call_raw, deliver_json, first_http, setup_sync};
use crate::tests_remote_org_history_page::hold_directory_with;

pub(crate) const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const OLD_ORG_ID: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NEW_ORG_ID: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ROOT_CTR_ID: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ORG_META_CTR: &str = "12121212-1212-4121-8121-121212121212";
pub(crate) const GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";
const ADMIN_GRP: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const MEMBER_GRP: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const META_DOC_ID: &str = "ffffffff-ffff-4fff-8fff-ffffffffffff";
pub(crate) const USER_ID: &str = "u-1";
pub(crate) const BOB_ID: &str = "44444444-4444-4444-8444-444444444444";
pub(crate) const NOW_ISO: &str = "2026-04-01T12:00:00.000Z";
pub(crate) const API: &str = "https://api.example";

pub(super) struct TestKeys {
    pub(super) verify_key: Vec<u8>,
    pub(super) sign_key: Vec<u8>,
    pub(super) encap_key: Vec<u8>,
    pub(super) decap_key: Vec<u8>,
    pub(super) signing_fp: String,
    pub(super) device_hash: String,
    /// What an enrolled device keeps to derive the key pair that opens what was
    /// sealed for the user.
    pub(super) epoch_secret: [u8; 32],
}

pub(super) fn gen_keys(seed: u8) -> TestKeys {
    let (verify_key, sign_key) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let epoch_secret = [seed.wrapping_add(1); 32];
    let pair = derive_user_encryption_key_pair(&epoch_secret).unwrap();
    let (encap_key, decap_key) = (pair.public_key, pair.secret_key.to_vec());
    let signing_fp = hex_lower(&sha256_bytes(&verify_key));
    let device_hash = hex_lower(&sha256_bytes(&encap_key));
    TestKeys {
        verify_key,
        sign_key,
        encap_key,
        decap_key,
        signing_fp,
        device_hash,
        epoch_secret,
    }
}

fn create_org_resp(org_id: &str, auth: &Value) -> Value {
    json!({
        "organizationId": org_id,
        "rootContainerId": ROOT_CTR_ID,
        "userId": USER_ID,
        "rootMetadataDocumentId": META_DOC_ID,
        "rootMetadataAccessEpoch": 1,
        "rootMetadataAccessStateHash": "4".repeat(64),
        "rootBundleDigest": "5".repeat(64),
        "organizationMetadataContainerId": ORG_META_CTR,
        "replacementAuthorization": auth,
    })
}

fn build_signed_replacement_auth(
    host: &crate::test_host::NativeCallbackHost,
    alice: &TestKeys,
) -> Value {
    let mut rng = HostRng::new(host);
    sign_organization_replacement_authorization(
        &mut rng,
        &OrganizationReplacementAuthorization {
            replaces_organization_id: OLD_ORG_ID.to_owned(),
            organization_id: NEW_ORG_ID.to_owned(),
            root_container_id: ROOT_CTR_ID.to_owned(),
            user_id: USER_ID.to_owned(),
            organization_state_hash: "1".repeat(64),
            admin_group_id: ADMIN_GRP.to_owned(),
            admin_group_state_hash: "2".repeat(64),
            member_group_id: MEMBER_GRP.to_owned(),
            member_group_state_hash: "3".repeat(64),
            root_manifest_hash: "4".repeat(64),
            root_metadata_document_id: META_DOC_ID.to_owned(),
            signer_device_id: "root".to_owned(),
            signer_key_fingerprint: alice.signing_fp.clone(),
            signature: String::new(),
        },
        &alice.verify_key,
        &alice.sign_key,
    )
    .unwrap()
    .to_json()
}

fn seed_replacement_attempt(host: &crate::test_host::NativeCallbackHost, auth_obj: &Value) {
    let mut storage = HostStoragePort::new(host);
    let _ = load_or_save_org_provisioning_attempt(
        &mut storage,
        &OrganizationProvisioningAttempt {
            replaced_organization_id: OLD_ORG_ID.to_owned(),
            user_id: USER_ID.to_owned(),
            organization_id: NEW_ORG_ID.to_owned(),
            root_container_id: ROOT_CTR_ID.to_owned(),
            identity_bundle_format: 1,
            serialized_artifacts: serde_json::to_string(&json!({
                "userId": USER_ID, "organizationId": NEW_ORG_ID, "rootContainerId": ROOT_CTR_ID,
                "adminGroupId": ADMIN_GRP, "memberGroupId": MEMBER_GRP, "replacementAuthorization": auth_obj
            }))
            .unwrap(),
            creation_intent: None,
            created_at: NOW_ISO.to_owned(),
        },
    )
    .unwrap();
}

#[test]
fn remote_org_create_and_finalize_replacement() {
    let (host, mut state) = setup_sync(true);
    let alice = gen_keys(0x61);
    let base_body = json!({
        "userId": USER_ID, "organizationId": NEW_ORG_ID, "rootContainerId": ROOT_CTR_ID,
        "adminGroupId": ADMIN_GRP, "memberGroupId": MEMBER_GRP
    });

    let c1 = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({ "operation": "createOrganization", "userId": USER_ID, "organizationId": NEW_ORG_ID, "rootContainerId": ROOT_CTR_ID, "requestBody": base_body }),
    );
    let (req, m, u, _) = first_http(&c1);
    assert_eq!(m, "POST");
    assert!(u.ends_with("/organizations"));
    let c1_done = deliver_json(
        &host,
        &mut state,
        req,
        200,
        &create_org_resp(NEW_ORG_ID, &Value::Null),
    );
    assert_eq!(c1_done["lastWorkflowResult"]["data"]["outcome"], "created");

    let auth_obj = build_signed_replacement_auth(&host, &alice);
    let mut rep_body = base_body;
    rep_body["replacementAuthorization"] = auth_obj.clone();
    let rep_start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "createOrganization", "userId": USER_ID, "organizationId": NEW_ORG_ID,
            "rootContainerId": ROOT_CTR_ID, "replacesOrganizationId": OLD_ORG_ID,
            "replacementSignerPublicKeyBase64": encode_canonical_base64(&alice.verify_key),
            "requestBody": rep_body
        }),
    );
    let (rep_id, _, _, _) = first_http(&rep_start);
    let rep_done = deliver_json(
        &host,
        &mut state,
        rep_id,
        200,
        &create_org_resp(NEW_ORG_ID, &auth_obj),
    );
    assert_eq!(rep_done["lastWorkflowResult"]["data"]["outcome"], "created");

    seed_replacement_attempt(&host, &auth_obj);
    let fin_start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "createOrganization", "finalizeReplacement": true,
            "replacesOrganizationId": OLD_ORG_ID, "userId": USER_ID,
            "replacementSignerPublicKeyBase64": encode_canonical_base64(&alice.verify_key),
        }),
    );
    let (fin_id, fin_method, _, fin_body) = first_http(&fin_start);
    assert_eq!(fin_method, "POST");
    assert_eq!(fin_body["finalizeReplacement"], true);
    let fin_done = deliver_json(
        &host,
        &mut state,
        fin_id,
        200,
        &create_org_resp(NEW_ORG_ID, &auth_obj),
    );
    assert_eq!(
        fin_done["lastWorkflowResult"]["data"]["outcome"],
        "finalized"
    );
}

#[test]
fn remote_org_leave_and_update_roster() {
    let (host, mut state) = setup_sync(true);
    let alice = gen_keys(0x63);

    // leaveOrganization (signed + withdraw paths)
    let lv = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "leaveOrganization",
            "organizationId": ORG_ID,
            "membersHead": {
                "principalId": MEMBER_GRP, "version": 1, "keyEpoch": 1,
                "stateHash": "c".repeat(64), "keyFingerprint": "d".repeat(64)
            },
            "signer": {
                "userId": USER_ID, "deviceId": "root",
                "signingPublicKeyBase64": encode_canonical_base64(&alice.verify_key),
                "signingSecretKeyBase64": encode_canonical_base64(&alice.sign_key)
            }
        }),
    );
    let (lv_id, lv_method, lv_url, lv_body) = first_http(&lv);
    assert_eq!(lv_method, "PUT");
    assert!(lv_url.ends_with(&format!("/organization-memberships/{ORG_ID}/leave-request")));
    assert!(lv_body["signature"].as_str().is_some_and(|s| !s.is_empty()));
    let lv_done = deliver_json(
        &host,
        &mut state,
        lv_id,
        200,
        &json!({ "organizationId": ORG_ID, "isPersonalOrganizationOwner": false, "syncPaused": true, "leaveRequestedAt": NOW_ISO }),
    );
    assert_eq!(lv_done["lastWorkflowResult"]["data"]["outcome"], "filed");

    let wd = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({ "operation": "leaveOrganization", "organizationId": ORG_ID, "withdraw": true }),
    );
    let (wd_id, wd_method, _, _) = first_http(&wd);
    assert_eq!(wd_method, "DELETE");
    let wd_done = deliver_json(
        &host,
        &mut state,
        wd_id,
        200,
        &json!({ "organizationId": ORG_ID, "isPersonalOrganizationOwner": false, "syncPaused": false, "leaveRequestedAt": Value::Null }),
    );
    assert_eq!(
        wd_done["lastWorkflowResult"]["data"]["outcome"],
        "withdrawn"
    );
}

#[test]
fn remote_org_update_roster_entry() {
    let (host, mut state) = setup_sync(true);
    let ur = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({ "operation": "updateRosterEntry", "organizationId": ORG_ID, "userId": BOB_ID, "profileDocumentId": "doc-prof-bob" }),
    );
    let (ur_id, ur_method, ur_url, ur_body) = first_http(&ur);
    assert_eq!(ur_method, "PUT");
    assert!(ur_url.ends_with(&format!("/organizations/{ORG_ID}/roster/{BOB_ID}")));
    assert_eq!(ur_body["profileDocumentId"], "doc-prof-bob");
    let ur_done = deliver_json(
        &host,
        &mut state,
        ur_id,
        200,
        &json!({
            "userId": BOB_ID, "status": "active", "isPersonalOrganizationOwner": false, "isSelf": false,
            "twoFactorRequired": false, "signingKeyFingerprint": "a".repeat(64),
            "encapsulationKeyFingerprint": "b".repeat(64), "profileDocumentId": "doc-prof-bob",
            "createdAt": NOW_ISO, "joinedAt": NOW_ISO, "updatedAt": NOW_ISO
        }),
    );
    assert_eq!(
        ur_done["lastWorkflowResult"]["data"]["rosterUser"]["profileDocumentId"],
        "doc-prof-bob"
    );
}

impl TestKeys {
    /// How a group policy lists the holder of these keys, and what it wraps the
    /// group key to.
    pub(crate) fn group_member(
        &self,
        user_id: &str,
        role: &str,
    ) -> (PrincipalProjectionEntry, MemberEncryptionTarget) {
        let entry =
            build_projection_member(API, user_id, role, &self.verify_key, &self.encap_key).unwrap();
        let target = MemberEncryptionTarget {
            user_id: user_id.to_owned(),
            user_device_state_hash: self.device_hash.clone(),
            user_key_epoch: 1,
            public_key: self.encap_key.clone(),
        };
        (entry, target)
    }
}

fn history_entry(out: &SignedPrincipalPolicyOutput) -> Value {
    let request = &out.request_json;
    let mut state = request["state"].clone();
    state["stateHash"] = json!(out.head.state_hash);
    json!({ "state": state, "projection": request["projection"], "grants": request["grants"] })
}

/// The server's answer for a two-version history.
pub(crate) fn two_version_history(
    g1: &SignedPrincipalPolicyOutput,
    g2: &SignedPrincipalPolicyOutput,
) -> Value {
    let current = history_entry(g2);
    json!({
        "currentState": current["state"],
        "currentProjection": current["projection"],
        "currentGrants": current["grants"],
        "previousStates": [history_entry(g1)],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": null },
    })
}

pub(crate) fn build_two_version_group_chain(
    host: &crate::test_host::NativeCallbackHost,
    alice: &TestKeys,
    bob: &TestKeys,
) -> (SignedPrincipalPolicyOutput, SignedPrincipalPolicyOutput) {
    let mut rng = HostRng::new(host);
    alice.verify_as(host, USER_ID);
    bob.verify_as(host, BOB_ID);
    let mut storage = HostStoragePort::new(host);
    let signer = PrincipalSigner {
        user_id: USER_ID,
        device_id: "root",
        signing_public_key: &alice.verify_key,
        signing_secret_key: &alice.sign_key,
        checkpoints: RecipientCheckpoints::load_with_identities(&mut storage).unwrap(),
    };
    let (alice_proj, alice_tgt) = alice.group_member(USER_ID, "admin");
    let (bob_proj, bob_tgt) = bob.group_member(BOB_ID, "member");
    let g1 = build_initial_group_policy(
        &mut rng,
        &signer,
        &InitialGroupPolicyInput {
            group_id: GROUP_ID,
            payload_ciphertext: "ct-g1",
            initial_projection: std::slice::from_ref(&alice_proj),
            initial_member_targets: std::slice::from_ref(&alice_tgt),
            initial_grants: &[],
            external_authority: None,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    let envs: Vec<PrincipalMemberEnvelope> = g1.request_json["memberEnvelopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| PrincipalMemberEnvelope {
            user_id: e["userId"].as_str().unwrap().to_owned(),
            user_device_state_hash: e["userDeviceStateHash"].as_str().unwrap().to_owned(),
            user_key_epoch: e["userKeyEpoch"].as_u64().unwrap(),
            member_key_fingerprint: e["memberKeyFingerprint"].as_str().unwrap().to_owned(),
            kem_cipher_text: e["kemCipherText"].as_str().unwrap().to_owned(),
            wrapped_key: e["wrappedKey"].as_str().unwrap().to_owned(),
        })
        .collect();
    let snap1 = CurrentPrincipalPolicySnapshot {
        head: g1.head.clone(),
        encapsulation_public_key: g1.request_json["state"]["encapsulationPublicKey"]
            .as_str()
            .unwrap()
            .to_owned(),
        payload_ciphertext: g1.request_json["encryptedPayload"]["ciphertext"]
            .as_str()
            .unwrap()
            .to_owned(),
        projection: vec![alice_proj],
        grants: vec![],
        member_envelopes: envs,
    };
    let g2 = build_add_group_member_policy(
        &mut rng,
        &signer,
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &snap1,
                external_authority: None,
                signed_at: NOW_ISO,
                container_mutations: None,
            },
            target_member: &bob_proj,
            target_encryption: &bob_tgt,
            current_member_targets: &[alice_tgt],
            signer_encryption_secret_key: Some(&alice.decap_key),
        },
    )
    .unwrap();
    (g1, g2)
}

#[test]
fn remote_org_load_verified_merkle_policy_history() {
    let (host, mut state) = setup_sync(true);
    let alice = gen_keys(0x65);
    let bob = gen_keys(0x75);
    let (g1, g2) = build_two_version_group_chain(&host, &alice, &bob);
    hold_directory_with(&host, &alice, &g2.head);
    let bad_fp = call_raw(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "loadPolicyHistory",
            "organizationId": ORG_ID,
            "principalType": "group",
            "principalId": GROUP_ID,
            "pinnedStateHash": g2.head.state_hash,
            "signers": [{
                "userId": USER_ID,
                "signingPublicKeyBase64": encode_canonical_base64(&alice.verify_key),
                "signingKeyFingerprint": "0".repeat(64)
            }],
        }),
    );
    assert_eq!(bad_fp["ok"], false);
    assert_eq!(bad_fp["code"], "invalid_params");

    let hist_start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "loadPolicyHistory",
            "organizationId": ORG_ID,
            "principalType": "group",
            "principalId": GROUP_ID,
            "pinnedStateHash": g2.head.state_hash,
            "signers": [{ "userId": USER_ID, "signingPublicKeyBase64": encode_canonical_base64(&alice.verify_key) }],
        }),
    );
    let (h_id, hm, _, _) = first_http(&hist_start);
    assert_eq!(hm, "GET");
    let history = two_version_history(&g1, &g2);
    let hist_done = deliver_json(&host, &mut state, h_id, 200, &history);
    assert_eq!(hist_done["lastWorkflowResult"]["ok"], true);
    assert_eq!(hist_done["lastWorkflowResult"]["data"]["treeSize"], 2);
    let mut storage = HostStoragePort::new(&host);
    let cp = get_principal_policy_checkpoint(&mut storage, "group", GROUP_ID)
        .unwrap()
        .unwrap();
    assert!(matches!(
        cp.pin,
        PrincipalPolicyPin::Pinned { version: 2, .. }
    ));
}
