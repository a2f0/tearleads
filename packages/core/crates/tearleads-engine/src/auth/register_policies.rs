//! Founding principal policy builders (`Admins`, `Members`, `Organization`)
//! for `POST /auth/register`.

use serde_json::Value;
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use crate::admin::policy_history::{
    PersistPolicyHistoryIndexInput, persist_verified_policy_history_index,
};
use crate::admin::policy_mutations::{SignPrincipalPolicyInput, sign_principal_policy_request};
use crate::admin::policy_mutations_ops::PrincipalKey;
use crate::admin::policy_types::{
    OrganizationAuthorityDescriptor, PrincipalGrantEntry, PrincipalHeadRef,
    PrincipalMemberEnvelope, PrincipalProjectionEntry, PrincipalSigner,
    encode_organization_authority_descriptor,
};
use crate::json_obj;
use crate::sync::SyncError;
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::document_write::random_uuid_v4;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

/// Shared signing context for founding organization provisioning artifacts
/// (used by both `POST /auth/register` and `POST /organizations`).
pub struct RegistrationAuthorContext<'a> {
    /// Canonical API origin URL bound into identity-bundle fingerprints.
    pub api_origin: &'a str,
    /// Founding user identifier.
    pub user_id: &'a str,
    /// Organization identifier being provisioned.
    pub organization_id: &'a str,
    /// Root ML-DSA-87 signing public key bytes.
    pub root_signing_public_key: &'a [u8],
    /// Root ML-KEM-1024 recovery encapsulation public key bytes.
    pub root_recovery_public_key: &'a [u8],
    /// Active signer ML-DSA-87 public key bytes.
    pub signer_signing_public_key: &'a [u8],
    /// Active signer ML-DSA-87 secret key bytes.
    pub signer_signing_secret_key: &'a [u8],
    /// Lowercase SHA-256 hex fingerprint of `signer_signing_public_key`.
    pub signer_key_fingerprint: &'a str,
    /// Wire `signerDeviceId` string (`signing-key:<fp>` or `device:<id>:<hash>`).
    pub signer_device_id: &'a str,
    /// Founding user device-chain state hash bound into member envelopes.
    pub user_device_state_hash: &'a str,
    /// Active user key epoch (`>= 1`).
    pub user_key_epoch: u64,
    /// 32-byte user epoch secret used to derive recipient encryption public keys.
    pub user_epoch_secret: &'a [u8; 32],
    /// ISO-8601 signing timestamp.
    pub signed_at: &'a str,
}

tearleads_core::debug_fields! { RegistrationAuthorContext<'_> {
    api_origin, user_id, organization_id, signer_device_id, user_key_epoch, ..
} }

/// Signed version-1 principal policy (group or organization) ready for request & SQLite cache.
#[derive(Clone)]
pub struct BuiltPrincipalPolicy {
    /// The policy's head.
    pub head: PrincipalHeadRef,
    /// Canonical base64-encoded ML-KEM-1024 public key.
    pub encapsulation_public_key_b64: String,
    /// Zeroized ML-KEM-1024 secret key bytes.
    pub(crate) secret_key: Zeroizing<Vec<u8>>,
    /// Complete wire request object (`state`, `encryptedPayload`, `projection`, `grants`, `memberEnvelopes`).
    pub request_json: Value,
}

tearleads_core::debug_fields! { BuiltPrincipalPolicy { head, .. } }

impl BuiltPrincipalPolicy {
    /// A part of the request, such as `state`.
    pub(super) fn part(&self, name: &str) -> Result<&Value, SyncError> {
        self.request_json
            .get(name)
            .ok_or_else(|| SyncError::Protocol(format!("a built principal policy has no {name}")))
    }

    /// Encodes a compact v1 policy reference JSON object (`principalType`, `principalId`, `version`, `stateHash`).
    #[must_use]
    pub fn policy_ref_json(&self) -> Value {
        json_obj! {
            "principalType": &self.head.principal_type, "principalId": &self.head.principal_id,
            "version": self.head.version, "stateHash": &self.head.state_hash,
        }
    }
}

/// Builds a version-1 principal policy for a group or organization, whose only member is
/// the founder.
pub(super) fn build_initial_principal_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    principal_type: &str,
    principal_id: &str,
    payload_ciphertext: &str,
    grants: &[(&str, &str)],
) -> Result<BuiltPrincipalPolicy, SyncError> {
    let key = PrincipalKey::generate(rng)?;
    let envelope = wrap_for_founder(rng, ctx, &key.secret_key)?;
    let founder = PrincipalProjectionEntry {
        user_id: ctx.user_id.to_owned(),
        role: "admin".to_owned(),
        identity_bundle_fingerprint: user_identity_bundle_fingerprint(
            ctx.api_origin,
            ctx.user_id,
            ctx.root_signing_public_key,
            ctx.root_recovery_public_key,
        ),
    };
    let grants: Vec<PrincipalGrantEntry> = grants
        .iter()
        .map(|&(container_id, access_level)| PrincipalGrantEntry {
            container_id: container_id.to_owned(),
            access_level: access_level.to_owned(),
        })
        .collect();
    let signer = PrincipalSigner {
        user_id: ctx.user_id,
        device_id: ctx.signer_device_id,
        signing_public_key: ctx.signer_signing_public_key,
        signing_secret_key: ctx.signer_signing_secret_key,
        checkpoints: RecipientCheckpoints::of_a_new_account(),
    };
    let mut policy = sign_principal_policy_request(
        rng,
        &signer,
        &SignPrincipalPolicyInput {
            key_epoch: 1,
            encapsulation_public_key: &key.public_key,
            key_fingerprint: &key.fingerprint,
            grants: &grants,
            member_envelopes: std::slice::from_ref(&envelope),
            ..SignPrincipalPolicyInput::first(
                principal_type,
                principal_id,
                payload_ciphertext,
                std::slice::from_ref(&founder),
                ctx.signed_at,
            )
        },
        None,
    )?;
    let _ = policy
        .request_json
        .get_mut("state")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| SyncError::protocol("a signed principal policy has no state"))?
        .insert(
            "stateHash".to_owned(),
            Value::String(policy.head.state_hash.clone()),
        );
    Ok(BuiltPrincipalPolicy {
        head: policy.head,
        encapsulation_public_key_b64: key.public_key,
        secret_key: key.secret_key,
        request_json: policy.request_json,
    })
}

/// Wraps a principal's key for the founder. Nothing has verified the founder's devices yet,
/// because this account or organization is only being made.
fn wrap_for_founder<R: RngPort + ?Sized>(
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    principal_secret_key: &[u8],
) -> Result<PrincipalMemberEnvelope, SyncError> {
    let founder = derive_user_encryption_key_pair(ctx.user_epoch_secret)?;
    let mut seed = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *seed)?;
    let recipient = DekRecipient {
        public_key: &founder.public_key,
        encapsulation_seed: &*seed,
    };
    let wrapped = wrap_dek(principal_secret_key, &[recipient])
        .map_err(|err| SyncError::Crypto(format!("principal member envelope wrap failed: {err}")))?
        .pop()
        .ok_or_else(|| SyncError::crypto("missing principal member envelope"))?;
    Ok(PrincipalMemberEnvelope {
        user_id: ctx.user_id.to_owned(),
        user_device_state_hash: ctx.user_device_state_hash.to_owned(),
        user_key_epoch: ctx.user_key_epoch,
        member_key_fingerprint: wrapped.key_fingerprint,
        kem_cipher_text: encode_canonical_base64(&wrapped.kem_ciphertext),
        wrapped_key: encode_canonical_base64(&wrapped.wrapped_key),
    })
}

/// Builds the founding `Admins`, `Members`, and `Organization` principal policies.
///
/// # Errors
/// Returns [`SyncError`] on RNG, KEM/signing, or serialization failure.
pub fn build_founding_principal_policies<R: RngPort + ?Sized>(
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    root_container_id: &str,
    org_metadata_container_id: &str,
    roster_container_id: &str,
) -> Result<
    (
        BuiltPrincipalPolicy,
        BuiltPrincipalPolicy,
        BuiltPrincipalPolicy,
    ),
    SyncError,
> {
    let admin_group_id = random_uuid_v4(rng)?;
    let member_group_id = random_uuid_v4(rng)?;
    let admin_payload =
        encode_canonical_base64(br#"{"format":"group-metadata-v1","role":"admins"}"#);
    let member_payload =
        encode_canonical_base64(br#"{"format":"group-metadata-v1","role":"members"}"#);

    let admin_policy = build_initial_principal_policy(
        rng,
        ctx,
        "group",
        &admin_group_id,
        &admin_payload,
        &[
            (root_container_id, "admin"),
            (org_metadata_container_id, "admin"),
            (roster_container_id, "admin"),
        ],
    )?;
    let member_policy = build_initial_principal_policy(
        rng,
        ctx,
        "group",
        &member_group_id,
        &member_payload,
        &[
            (org_metadata_container_id, "read"),
            (roster_container_id, "read"),
        ],
    )?;

    let org_payload = encode_organization_authority_descriptor(&OrganizationAuthorityDescriptor {
        organization_id: ctx.organization_id.to_owned(),
        admin_group_id,
        member_group_id,
        group_heads: vec![admin_policy.head.clone(), member_policy.head.clone()],
    })?;
    let org_policy = build_initial_principal_policy(
        rng,
        ctx,
        "organization",
        ctx.organization_id,
        &org_payload,
        &[],
    )?;
    Ok((admin_policy, member_policy, org_policy))
}

/// Persists founding v1 policies, checkpoints, bundles, and best-effort history
/// indexes plus `organization_policy_directories` rows into `tx`.
///
/// # Errors
/// Returns [`SyncError`] on serialization, checkpoint/bundle SQLite failure, or
/// if the nested best-effort history-index savepoint fails to roll back.
pub fn persist_founding_principal_policies<S: StoragePort + ?Sized>(
    tx: &mut S,
    org_id: &str,
    policies: &[&BuiltPrincipalPolicy],
    now_iso: &str,
) -> Result<(), SyncError> {
    let to_json = |v: &Value| {
        serde_json::to_string(v)
            .map_err(|err| SyncError::Protocol(format!("failed to serialize policy JSON: {err}")))
    };
    for p in policies {
        let PrincipalHeadRef {
            principal_type,
            principal_id,
            state_hash,
            ..
        } = &p.head;
        let state = p.part("state")?;
        let payload = p.part("encryptedPayload")?;
        let projection = p.part("projection")?;
        let grants = p.part("grants")?;
        let member_envelopes = p.part("memberEnvelopes")?;
        let _ = pin_principal_policy_owner(tx, principal_type, principal_id, org_id)?;
        let _ = advance_principal_policy_checkpoint(
            tx,
            principal_type,
            principal_id,
            org_id,
            1,
            state_hash,
            now_iso,
        )?;
        let bundle = PrincipalPolicyBundle {
            principal_type: principal_type.clone(),
            principal_id: principal_id.clone(),
            state_hash: state_hash.clone(),
            is_current: true,
            identity_bundle_format: 1,
            current_state_json: to_json(state)?,
            current_payload_json: to_json(payload)?,
            current_projection_json: to_json(projection)?,
            current_grants_json: to_json(grants)?,
            current_member_envelopes_json: to_json(member_envelopes)?,
            previous_states_json: "[]".to_owned(),
            updated_at: now_iso.to_owned(),
        };
        let _ = save_current_principal_policy_bundle(
            tx,
            &bundle,
            1,
            None,
            Some((1, state_hash.as_str())),
            &[],
        )?;
        let entry = json_obj! { "state": state, "projection": projection, "grants": grants };
        let current_bundle = json_obj! {
            "currentState": state, "currentProjection": projection, "currentGrants": grants,
            "currentPayload": payload, "currentMemberEnvelopes": member_envelopes,
        };
        let payload_ct = payload.get("ciphertext").and_then(Value::as_str);
        crate::sync::error::run_best_effort_savepoint(tx, "persist_reg_policy_idx", |sp| {
            let idx = PersistPolicyHistoryIndexInput {
                organization_id: org_id,
                principal_type,
                principal_id,
                entries: std::slice::from_ref(&entry),
                current_bundle: Some(&current_bundle),
                current_payload_ciphertext: payload_ct,
                force_full_rewrite: false,
            };
            persist_verified_policy_history_index(sp, &idx)
        })?;
    }
    Ok(())
}
