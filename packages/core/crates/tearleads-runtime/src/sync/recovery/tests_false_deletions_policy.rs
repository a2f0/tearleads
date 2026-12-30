//! Who signed an organization, as a server tells it.

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, upsert_trusted_user_identity_pin,
};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, PrincipalSigner, build_initial_group_policy,
    build_initial_organization_policy, build_projection_member,
};
use tearleads_engine::admin::policy_types::MemberEncryptionTarget;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;

use super::NOW;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::org::tests_remote_org_mutations::API;
use crate::sync::tests_live_sync::setup_authed_engine;
use crate::sync::tests_live_sync_fixtures::LiveActor;
use crate::test_host::NativeCallbackHost;

pub(super) fn pin_identity(
    host: &NativeCallbackHost,
    actor: &LiveActor,
    provenance: IdentityPinProvenance,
) {
    let (author, target) = (&actor.author, &actor.target);
    let pin = TrustedUserIdentityPin {
        identity_trust_domain: API.to_owned(),
        user_id: author.signer_user_id.clone(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: encode_canonical_base64(&author.signer_public_key),
        signing_key_fingerprint: actor.signer_fp.clone(),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: encode_canonical_base64(&target.public_key),
        encapsulation_key_fingerprint: target.key_fingerprint.clone(),
        first_seen_at: NOW.to_owned(),
        provenance,
    };
    let _ = upsert_trusted_user_identity_pin(&mut HostStoragePort::new(host), &pin).unwrap();
}

/// The policy that `founder` signed for a new organization, as it is served.
pub(super) fn policy_of(organization_id: &str, founder: &LiveActor) -> Value {
    let (host, ..) = &setup_authed_engine(false);
    let mut rng = HostRng::new(host);
    pin_identity(host, founder, IdentityPinProvenance::SelfPin);
    let devices = UserDeviceChainCheckpoint {
        identity_trust_domain: API.to_owned(),
        user_id: founder.author.signer_user_id.clone(),
        root_signing_key_fingerprint: founder.signer_fp.clone(),
        root_recovery_key_fingerprint: founder.target.key_fingerprint.clone(),
        version: 1,
        state_hash: founder.target.user_device_state_hash.clone(),
        updated_at: NOW.to_owned(),
    };
    let mut storage = HostStoragePort::new(host);
    let _ = advance_user_device_chain_checkpoint(&mut storage, &devices).unwrap();
    let (user_id, keys) = (founder.author.signer_user_id.as_str(), &founder.target);
    let signer = PrincipalSigner {
        user_id,
        device_id: "root",
        signing_public_key: &founder.author.signer_public_key,
        signing_secret_key: &founder.author.signer_secret_key,
        checkpoints: RecipientCheckpoints::load_with_identities(&mut storage).unwrap(),
    };
    let signed_by = &founder.author.signer_public_key;
    let member =
        build_projection_member(API, user_id, "admin", signed_by, &keys.public_key).unwrap();
    let target = MemberEncryptionTarget {
        user_id: user_id.to_owned(),
        user_device_state_hash: keys.user_device_state_hash.clone(),
        user_key_epoch: 1,
        public_key: keys.public_key.clone(),
    };
    let [admins, members] =
        ["dddddddd", "eeeeeeee"].map(|id| format!("{id}-dddd-4ddd-8ddd-dddddddddddd"));
    let group_heads = [&admins, &members].map(|group_id| {
        let input = InitialGroupPolicyInput {
            group_id,
            payload_ciphertext: "ct-sys",
            initial_projection: std::slice::from_ref(&member),
            initial_member_targets: std::slice::from_ref(&target),
            initial_grants: &[],
            external_authority: None,
            signed_at: NOW,
        };
        build_initial_group_policy(&mut rng, &signer, &input)
            .unwrap()
            .head
    });
    let input = InitialOrgPolicyInput {
        organization_id,
        admin_group_id: &admins,
        member_group_id: &members,
        group_heads: &group_heads,
        founder_projection: &member,
        founder_target: &target,
        signed_at: NOW,
    };
    let policy = build_initial_organization_policy(&mut rng, &signer, &input).unwrap();
    let request = &policy.request_json;
    let mut state = request["state"].clone();
    state["stateHash"] = json!(policy.head.state_hash);
    let about = json!({ "principalType": "organization", "principalId": organization_id });
    let mut envelopes = about.clone();
    envelopes["epoch"] = json!(policy.head.key_epoch);
    envelopes["stateHash"] = json!(policy.head.state_hash);
    envelopes["envelopes"] = request["memberEnvelopes"].clone();
    let mut page = about;
    page["currentState"] = state;
    page["currentProjection"] = request["projection"].clone();
    page["currentGrants"] = request["grants"].clone();
    page["currentPayload"] = request["encryptedPayload"].clone();
    page["currentMemberEnvelopes"] = envelopes;
    page["previousStates"] = json!([]);
    page
}
