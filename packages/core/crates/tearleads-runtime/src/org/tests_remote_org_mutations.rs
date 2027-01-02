#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::org_ops::{
    OrganizationProvisioningAttempt, load_or_save_org_provisioning_attempt,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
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
use tearleads_proto::engine::v1::RemoteOrgWorkflowOperation;

use crate::auth::tests_remote_auth_ops::setup_sync;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::org::tests_remote_org_history_page::hold_directory_with;
use crate::test_host::{
    deliver_http_json_proto, find_proto_http, last_remote_workflow_result, open_identity_proto,
    org_load_history_page_req, org_op_req, parse_workflow_data_json, remote_org_proto,
};

#[path = "tests_remote_org_served_people.rs"]
mod served_people;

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

pub(crate) struct TestKeys {
    pub(crate) verify_key: Vec<u8>,
    pub(crate) sign_key: Vec<u8>,
    pub(crate) encap_key: Vec<u8>,
    pub(crate) decap_key: Vec<u8>,
    /// Belongs to the identity, with `verify_key`. Nothing is sealed to it for a device.
    pub(crate) recovery_key: Vec<u8>,
    pub(crate) recovery_secret_key: Vec<u8>,
    pub(crate) signing_fp: String,
    pub(crate) device_hash: String,
    /// What an enrolled device keeps to derive the key pair that opens what was
    /// sealed for the user.
    pub(crate) epoch_secret: [u8; 32],
}

impl TestKeys {
    pub(crate) fn open_identity(
        &self,
        host: &crate::test_host::NativeCallbackHost,
        state: &mut crate::session_state::WasmEngineState,
    ) -> String {
        open_identity_proto(
            host,
            state,
            &self.verify_key,
            &self.sign_key,
            &self.recovery_key,
            &self.recovery_secret_key,
        )
        .signing_fingerprint
    }
}

pub(crate) fn gen_keys(seed: u8) -> TestKeys {
    let (verify_key, sign_key) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let epoch_secret = [seed.wrapping_add(1); 32];
    let pair = derive_user_encryption_key_pair(&epoch_secret).unwrap();
    let (encap_key, decap_key) = (pair.public_key, pair.secret_key.to_vec());
    let (recovery_key, recovery_secret_key) = ml_kem1024_keygen(&[seed; 64]).unwrap();
    let signing_fp = hex_lower(&sha256_bytes(&verify_key));
    let device_hash = hex_lower(&sha256_bytes(&encap_key));
    TestKeys {
        verify_key,
        sign_key,
        encap_key,
        decap_key,
        recovery_key,
        recovery_secret_key,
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
fn remote_org_finalizes_a_replacement() {
    let (host, mut state) = setup_sync(true);
    let alice = gen_keys(0x61);
    let auth_obj = build_signed_replacement_auth(&host, &alice);
    seed_replacement_attempt(&host, &auth_obj);
    let mut fin_req = org_op_req(RemoteOrgWorkflowOperation::CreateOrganization);
    fin_req.finalize_replacement = true;
    fin_req.replaces_organization_id = Some(OLD_ORG_ID.to_owned());
    fin_req.user_id = Some(USER_ID.to_owned());
    fin_req.replacement_signer_public_key = Some(alice.verify_key.clone());
    let fin_start = remote_org_proto(&host, &mut state, &fin_req);
    let (fin_id, fin_method, _, fin_body) = find_proto_http(&fin_start).unwrap();
    assert_eq!(fin_method, "POST");
    assert_eq!(fin_body["finalizeReplacement"], true);
    let fin_done = deliver_http_json_proto(
        &host,
        &mut state,
        fin_id,
        200,
        &create_org_resp(NEW_ORG_ID, &auth_obj),
    );
    assert_eq!(
        parse_workflow_data_json(last_remote_workflow_result(&fin_done))["outcome"],
        "finalized"
    );
}

#[test]
fn remote_org_update_roster_entry() {
    let (host, mut state) = setup_sync(true);
    let mut ur_req = org_op_req(RemoteOrgWorkflowOperation::UpdateRosterEntry);
    ur_req.organization_id = Some(ORG_ID.to_owned());
    ur_req.user_id = Some(BOB_ID.to_owned());
    ur_req.profile_document_id = Some("doc-prof-bob".to_owned());
    let ur = remote_org_proto(&host, &mut state, &ur_req);
    let (ur_id, ur_method, ur_url, ur_body) = find_proto_http(&ur).unwrap();
    assert_eq!(ur_method, "PUT");
    assert!(ur_url.ends_with(&format!("/organizations/{ORG_ID}/roster/{BOB_ID}")));
    assert_eq!(ur_body["profileDocumentId"], "doc-prof-bob");
    let ur_done = deliver_http_json_proto(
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
        parse_workflow_data_json(last_remote_workflow_result(&ur_done))["rosterUser"]["profileDocumentId"],
        "doc-prof-bob"
    );
}

impl TestKeys {
    /// Signs as `user_id`, with their root keys, on top of what `host` has verified.
    pub(crate) fn signer<'a>(
        &'a self,
        host: &crate::test_host::NativeCallbackHost,
        user_id: &'a str,
    ) -> PrincipalSigner<'a> {
        let mut storage = HostStoragePort::new(host);
        PrincipalSigner {
            user_id,
            device_id: "root",
            signing_public_key: &self.verify_key,
            signing_secret_key: &self.sign_key,
            checkpoints: RecipientCheckpoints::load_with_identities(&mut storage).unwrap(),
        }
    }

    /// How a group policy lists the holder of these keys, and what it wraps the
    /// group key to.
    pub(crate) fn group_member(
        &self,
        user_id: &str,
        role: &str,
    ) -> (PrincipalProjectionEntry, MemberEncryptionTarget) {
        let entry =
            build_projection_member(API, user_id, role, &self.verify_key, &self.recovery_key)
                .unwrap();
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
    let signer = alice.signer(host, USER_ID);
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
fn a_page_of_a_history_records_how_far_it_was_verified() {
    let (host, mut state) = setup_sync(true);
    let (alice, bob) = (gen_keys(0x65), gen_keys(0x75));
    let (g1, g2) = build_two_version_group_chain(&host, &alice, &bob);
    hold_directory_with(&host, &alice, &g2.head);
    let read = org_load_history_page_req(ORG_ID, "group", GROUP_ID, &g2.head.state_hash);
    let started = remote_org_proto(&host, &mut state, &read);
    let (request, method, ..) = find_proto_http(&started).unwrap();
    assert_eq!(method, "GET");
    let history = two_version_history(&g1, &g2);
    let done = deliver_http_json_proto(&host, &mut state, request, 200, &history);
    let result = last_remote_workflow_result(&done);
    assert!(result.ok, "{done:?}");
    assert_eq!(
        parse_workflow_data_json(result)["entries"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let mut storage = HostStoragePort::new(&host);
    let cp = get_principal_policy_checkpoint(&mut storage, "group", GROUP_ID)
        .unwrap()
        .unwrap();
    assert!(matches!(
        cp.pin,
        PrincipalPolicyPin::Pinned { version: 2, .. }
    ));
}
