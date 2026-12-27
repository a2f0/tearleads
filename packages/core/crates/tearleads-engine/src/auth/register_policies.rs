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
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::principal::{
    PrincipalState, principal_container_grant_root, principal_member_envelopes_root,
    principal_membership_root, principal_projection_root, principal_state_payload_ciphertext_hash,
    verify_signed_principal_state,
};
use tearleads_core::keying::{Obligations, read_artifact};
use tearleads_core::pqc::{ml_dsa87_sign, ml_kem1024_keygen};
use zeroize::Zeroizing;

use crate::admin::policy_history::{
    PersistPolicyHistoryIndexInput, persist_verified_policy_history_index,
};
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::document_write::random_uuid_v4;
use crate::sync::{SyncError, artifact_from_json, hex_lower, verify_obligations};
use crate::{json_arr, json_obj};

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

impl std::fmt::Debug for RegistrationAuthorContext<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegistrationAuthorContext")
            .field("api_origin", &self.api_origin)
            .field("user_id", &self.user_id)
            .field("organization_id", &self.organization_id)
            .field("signer_device_id", &self.signer_device_id)
            .field("user_key_epoch", &self.user_key_epoch)
            .finish_non_exhaustive()
    }
}

/// Signed version-1 principal policy (group or organization) ready for request & SQLite cache.
#[derive(Clone)]
pub struct BuiltPrincipalPolicy {
    /// `"group"` or `"organization"`.
    pub principal_type: String,
    /// Principal UUID.
    pub principal_id: String,
    /// Verified SHA-256 hex state hash.
    pub state_hash: String,
    /// Lowercase SHA-256 hex fingerprint of the principal encapsulation public key.
    pub key_fingerprint: String,
    /// Canonical base64-encoded ML-KEM-1024 public key.
    pub encapsulation_public_key_b64: String,
    /// Zeroized ML-KEM-1024 secret key bytes.
    pub(crate) secret_key: Zeroizing<Vec<u8>>,
    /// Signed principal state JSON object.
    pub state_json: Value,
    /// Encrypted payload JSON (`{ ciphertext }`).
    pub payload_json: Value,
    /// Signed projection array JSON.
    pub projection_json: Value,
    /// Signed container grants array JSON.
    pub grants_json: Value,
    /// Wrapped member envelopes array JSON.
    pub member_envelopes_json: Value,
    /// Complete wire request object (`state`, `encryptedPayload`, `projection`, `grants`, `memberEnvelopes`).
    pub request_json: Value,
}

impl std::fmt::Debug for BuiltPrincipalPolicy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "BuiltPrincipalPolicy {{ principal_type: {:?}, principal_id: {:?}, state_hash: {:?}, .. }}",
            self.principal_type, self.principal_id, self.state_hash
        )
    }
}

impl BuiltPrincipalPolicy {
    /// Encodes a full v1 `PrincipalHeadRef` JSON object referencing this policy.
    #[must_use]
    pub fn referenced_head_json(&self) -> Value {
        json_obj! {
            "principalType": &self.principal_type,
            "principalId": &self.principal_id,
            "version": 1,
            "keyEpoch": 1,
            "stateHash": &self.state_hash,
            "keyFingerprint": &self.key_fingerprint,
        }
    }

    /// Encodes a compact v1 policy reference JSON object (`principalType`, `principalId`, `version`, `stateHash`).
    #[must_use]
    pub fn policy_ref_json(&self) -> Value {
        json_obj! {
            "principalType": &self.principal_type,
            "principalId": &self.principal_id,
            "version": 1,
            "stateHash": &self.state_hash,
        }
    }
}

/// Builds and self-verifies a version-1 principal policy for a group or organization.
pub(super) fn build_initial_principal_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    principal_type: &str,
    principal_id: &str,
    payload_ciphertext: &str,
    grants: &[(&str, &str)],
) -> Result<BuiltPrincipalPolicy, SyncError> {
    let mut kem_seed = Zeroizing::new([0_u8; 64]);
    rng.fill_bytes(&mut *kem_seed)?;
    let (pub_key, secret_raw) = ml_kem1024_keygen(&*kem_seed)?;
    let secret_key = Zeroizing::new(secret_raw);
    let enc_pk_b64 = encode_canonical_base64(&pub_key);
    let key_fp = hex_lower(&sha256_bytes(&pub_key));

    let roots = build_policy_roots(rng, ctx, &secret_key, payload_ciphertext, grants)?;
    let unsigned_state = json_obj! {
        "principalType": principal_type,
        "principalId": principal_id,
        "version": 1,
        "prevStateHash": Value::Null,
        "keyEpoch": 1,
        "encapsulationPublicKey": &enc_pk_b64,
        "keyFingerprint": &key_fp,
        "membershipMode": "projection",
        "membershipRoot": roots.membership_root,
        "memberEnvelopesRoot": roots.member_envelopes_root,
        "projectionRoot": roots.projection_root,
        "grantRoot": roots.grant_root,
        "payloadCiphertextHash": roots.payload_ciphertext_hash,
        "memberCount": 1,
        "grantCount": roots.grant_count,
        "externalAuthority": Value::Null,
        "signedAt": ctx.signed_at,
        "signerDeviceId": ctx.signer_device_id,
        "signerUserId": ctx.user_id,
        "signerUserKeyFingerprint": ctx.signer_key_fingerprint,
    };
    let (state_json, state_hash) = sign_and_verify_principal_state(rng, ctx, &unsigned_state)?;

    let payload_json = json_obj! { "ciphertext": payload_ciphertext };
    let request_json = json_obj! {
        "state": &state_json,
        "encryptedPayload": &payload_json,
        "projection": &roots.projection_json,
        "grants": &roots.grants_json,
        "memberEnvelopes": &roots.member_envelopes_json,
    };
    Ok(BuiltPrincipalPolicy {
        principal_type: principal_type.to_owned(),
        principal_id: principal_id.to_owned(),
        state_hash,
        key_fingerprint: key_fp,
        encapsulation_public_key_b64: enc_pk_b64,
        secret_key,
        state_json,
        payload_json,
        projection_json: roots.projection_json,
        grants_json: roots.grants_json,
        member_envelopes_json: roots.member_envelopes_json,
        request_json,
    })
}

struct PolicyRoots {
    member_envelopes_json: Value,
    projection_json: Value,
    grants_json: Value,
    grant_count: usize,
    membership_root: String,
    projection_root: String,
    grant_root: String,
    member_envelopes_root: String,
    payload_ciphertext_hash: String,
}

fn build_policy_roots<R: RngPort + ?Sized>(
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    encapsulation_sk: &[u8],
    payload_ciphertext: &str,
    grants: &[(&str, &str)],
) -> Result<PolicyRoots, SyncError> {
    let user_enc_pair = derive_user_encryption_key_pair(ctx.user_epoch_secret)?;
    let mut wrap_seed = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *wrap_seed)?;
    let wrapped_list = wrap_dek(
        encapsulation_sk,
        &[DekRecipient {
            public_key: &user_enc_pair.public_key,
            encapsulation_seed: &*wrap_seed,
        }],
    )
    .map_err(|err| SyncError::Crypto(format!("principal member envelope wrap failed: {err}")))?;
    let wrapped = wrapped_list
        .first()
        .ok_or_else(|| SyncError::crypto("missing principal member envelope"))?;

    let member_envelopes_json = json_arr![json_obj! {
        "userId": ctx.user_id,
        "userDeviceStateHash": ctx.user_device_state_hash,
        "userKeyEpoch": ctx.user_key_epoch,
        "memberKeyFingerprint": &wrapped.key_fingerprint,
        "kemCipherText": encode_canonical_base64(&wrapped.kem_ciphertext),
        "wrappedKey": encode_canonical_base64(&wrapped.wrapped_key),
    }];
    let identity_bundle_fp = user_identity_bundle_fingerprint(
        ctx.api_origin,
        ctx.user_id,
        ctx.root_signing_public_key,
        ctx.root_recovery_public_key,
    );
    let projection_json = json_arr![json_obj! {
        "userId": ctx.user_id,
        "role": "admin",
        "identityBundleFingerprint": identity_bundle_fp,
    }];
    let members_json = json_arr![json_obj! { "userId": ctx.user_id }];

    let mut sorted_grants: Vec<(&str, &str)> = grants.to_vec();
    tearleads_core::canonical::sort_stable_by(&mut sorted_grants, |a, b| {
        compare_canonical_strings(a.0, b.0)
    });
    let grants_json = Value::Array(
        sorted_grants
            .iter()
            .map(|&(cid, level)| json_obj! { "containerId": cid, "accessLevel": level })
            .collect(),
    );

    let membership_root = hex_lower(&read_artifact(
        Some(&artifact_from_json(&members_json)?),
        "members",
        principal_membership_root,
    )??);
    let projection_root = hex_lower(&read_artifact(
        Some(&artifact_from_json(&projection_json)?),
        "projection",
        principal_projection_root,
    )??);
    let grant_root = hex_lower(&read_artifact(
        Some(&artifact_from_json(&grants_json)?),
        "grants",
        principal_container_grant_root,
    )??);
    let member_envelopes_root = hex_lower(&read_artifact(
        Some(&artifact_from_json(&member_envelopes_json)?),
        "memberEnvelopes",
        principal_member_envelopes_root,
    )??);
    let payload_ciphertext_hash =
        hex_lower(&principal_state_payload_ciphertext_hash(payload_ciphertext));
    Ok(PolicyRoots {
        member_envelopes_json,
        projection_json,
        grants_json,
        grant_count: sorted_grants.len(),
        membership_root,
        projection_root,
        grant_root,
        member_envelopes_root,
        payload_ciphertext_hash,
    })
}

fn sign_and_verify_principal_state<R: RngPort + ?Sized>(
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    unsigned_state: &Value,
) -> Result<(Value, String), SyncError> {
    let state_art = artifact_from_json(unsigned_state)?;
    let (frame, state_hash) = read_artifact(Some(&state_art), "principalState", |v| {
        let st = PrincipalState::normalize(v)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>((st.frame(), hex_lower(&st.hash())))
    })??;
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let sig_b64 = encode_canonical_base64(&ml_dsa87_sign(
        &frame,
        ctx.signer_signing_secret_key,
        &*hedge,
        &[],
        false,
    )?);

    let mut signed_map = unsigned_state
        .as_object()
        .cloned()
        .ok_or_else(|| SyncError::protocol("principal state must be object"))?;
    signed_map.insert("stateHash".to_owned(), Value::String(state_hash.clone()));
    signed_map.insert("signature".to_owned(), Value::String(sig_b64));
    let state_json = Value::Object(signed_map);

    let signed_art = artifact_from_json(&state_json)?;
    let mut obligations = Obligations::new();
    read_artifact(Some(&signed_art), "signedPrincipalState", |v| {
        verify_signed_principal_state(v, ctx.signer_signing_public_key, &mut obligations)
            .map(|_| ())
    })??;
    verify_obligations(&obligations)?;
    Ok((state_json, state_hash))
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
        ],
    )?;
    let member_policy = build_initial_principal_policy(
        rng,
        ctx,
        "group",
        &member_group_id,
        &member_payload,
        &[(org_metadata_container_id, "read")],
    )?;

    let mut group_heads = [
        admin_policy.referenced_head_json(),
        member_policy.referenced_head_json(),
    ];
    tearleads_core::canonical::sort_stable_by(&mut group_heads, |a, b| {
        compare_canonical_strings(
            a.get("principalId").and_then(Value::as_str).unwrap_or(""),
            b.get("principalId").and_then(Value::as_str).unwrap_or(""),
        )
    });
    let org_descriptor = json_obj! {
        "version": 2,
        "organizationId": ctx.organization_id,
        "adminGroupId": &admin_group_id,
        "memberGroupId": &member_group_id,
        "groupHeads": group_heads.as_slice(),
    };
    let org_desc_bytes = serde_json::to_vec(&org_descriptor).map_err(|err| {
        SyncError::Protocol(format!(
            "failed to serialize org authority descriptor: {err}"
        ))
    })?;
    let org_payload = encode_canonical_base64(&org_desc_bytes);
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
        let _ = pin_principal_policy_owner(tx, &p.principal_type, &p.principal_id, org_id)?;
        let _ = advance_principal_policy_checkpoint(
            tx,
            &p.principal_type,
            &p.principal_id,
            org_id,
            1,
            &p.state_hash,
            now_iso,
        )?;
        let bundle = PrincipalPolicyBundle {
            principal_type: p.principal_type.clone(),
            principal_id: p.principal_id.clone(),
            state_hash: p.state_hash.clone(),
            is_current: true,
            identity_bundle_format: 1,
            current_state_json: to_json(&p.state_json)?,
            current_payload_json: to_json(&p.payload_json)?,
            current_projection_json: to_json(&p.projection_json)?,
            current_grants_json: to_json(&p.grants_json)?,
            current_member_envelopes_json: to_json(&p.member_envelopes_json)?,
            previous_states_json: "[]".to_owned(),
            updated_at: now_iso.to_owned(),
        };
        let _ = save_current_principal_policy_bundle(
            tx,
            &bundle,
            1,
            None,
            Some((1, p.state_hash.as_str())),
            &[],
        )?;
        let entry = json_obj! { "state": &p.state_json, "projection": &p.projection_json, "grants": &p.grants_json };
        let current_bundle = json_obj! {
            "currentState": &p.state_json, "currentProjection": &p.projection_json,
            "currentGrants": &p.grants_json, "currentPayload": &p.payload_json,
            "currentMemberEnvelopes": &p.member_envelopes_json,
        };
        let payload_ct = p.payload_json.get("ciphertext").and_then(Value::as_str);
        let sp = run_in_savepoint(tx, "persist_reg_policy_idx", |sp| {
            let idx = PersistPolicyHistoryIndexInput {
                organization_id: org_id,
                principal_type: &p.principal_type,
                principal_id: &p.principal_id,
                entries: std::slice::from_ref(&entry),
                current_bundle: Some(&current_bundle),
                current_payload_ciphertext: payload_ct,
                force_full_rewrite: false,
            };
            persist_verified_policy_history_index(sp, &idx)
                .map_err(|e| tearleads_client::repos::RepoError::Conflict(e.to_string()))
        });
        if let Err(err @ tearleads_client::repos::RepoError::SavepointRollbackFailed { .. }) = sp {
            return Err(err.into());
        }
    }
    Ok(())
}
