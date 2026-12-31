//! The policy of an organization that the mock account founded, signed by its own key.

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, upsert_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::derive_identity_key_pairs;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, PrincipalSigner, build_initial_group_policy,
    build_initial_organization_policy, build_projection_member,
};
use tearleads_engine::admin::policy_types::MemberEncryptionTarget;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeRng;

use crate::error::CliError;
use crate::online_sync_mock_crypto::{CryptoFixture, NOW, ORG_PERSONAL, USER_ID};

/// Pins the account's own keys for `api` in `store` and returns version 1 of
/// `ORG_PERSONAL` as the server answers it.
pub(crate) fn self_founded_org_policy_response(
    store: &mut NativeAccountStore,
    fill: u8,
    fx: &CryptoFixture,
    api: &str,
) -> Result<Value, CliError> {
    let keys = derive_identity_key_pairs(&[fill; 32])?;
    let rec_fp = hex_lower(&sha256_bytes(&keys.encapsulation_public_key));
    let _ = upsert_trusted_user_identity_pin(
        store.db_mut(),
        &TrustedUserIdentityPin {
            identity_trust_domain: api.to_owned(),
            user_id: USER_ID.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&keys.signing_public_key),
            signing_key_fingerprint: fx.root_sign_fp.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&keys.encapsulation_public_key),
            encapsulation_key_fingerprint: rec_fp.clone(),
            first_seen_at: NOW.to_owned(),
            provenance: IdentityPinProvenance::SelfPin,
        },
    )?;
    let _ = advance_user_device_chain_checkpoint(
        store.db_mut(),
        &UserDeviceChainCheckpoint {
            identity_trust_domain: api.to_owned(),
            user_id: USER_ID.to_owned(),
            root_signing_key_fingerprint: fx.root_sign_fp.clone(),
            root_recovery_key_fingerprint: rec_fp,
            version: 1,
            state_hash: fx.device_state_hash.clone(),
            updated_at: NOW.to_owned(),
        },
    )?;
    let signer = PrincipalSigner {
        user_id: USER_ID,
        device_id: "root",
        signing_public_key: &keys.signing_public_key,
        signing_secret_key: &keys.signing_secret_key,
        checkpoints: RecipientCheckpoints::load_with_identities(store.db_mut())?,
    };
    let member = build_projection_member(
        api,
        USER_ID,
        "admin",
        &keys.signing_public_key,
        &keys.encapsulation_public_key,
    )?;
    let target = MemberEncryptionTarget {
        user_id: USER_ID.to_owned(),
        user_device_state_hash: fx.device_state_hash.clone(),
        user_key_epoch: 1,
        public_key: fx.user_enc_pk.clone(),
    };
    let mut rng = NativeRng;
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
        build_initial_group_policy(&mut rng, &signer, &input).map(|group| group.head)
    });
    let [Ok(admin_head), Ok(member_head)] = group_heads else {
        return Err(CliError::Runtime("mock group policy failed".to_owned()));
    };
    let policy = build_initial_organization_policy(
        &mut rng,
        &signer,
        &InitialOrgPolicyInput {
            organization_id: ORG_PERSONAL,
            admin_group_id: &admins,
            member_group_id: &members,
            group_heads: &[admin_head, member_head],
            founder_projection: &member,
            founder_target: &target,
            signed_at: NOW,
        },
    )?;
    let req = &policy.request_json;
    let mut state = req["state"].clone();
    state["stateHash"] = json!(policy.head.state_hash);
    Ok(json!({
        "principalType": "organization",
        "principalId": ORG_PERSONAL,
        "currentState": state,
        "currentProjection": req["projection"],
        "currentGrants": req["grants"],
        "currentPayload": req["encryptedPayload"],
        "currentMemberEnvelopes": {
            "principalType": "organization",
            "principalId": ORG_PERSONAL,
            "epoch": policy.head.key_epoch,
            "stateHash": policy.head.state_hash,
            "envelopes": req["memberEnvelopes"],
        },
        "previousStates": [],
    }))
}
