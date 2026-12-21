//! Core principal policy signing, ML-KEM-1024 member key wrapping/unwrapping,
//! and server commit receipt verification.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::{StringSet, compare_canonical_strings};
use tearleads_core::envelope::dek::{DekRecipient, WrappedDekRef, unwrap_dek, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::principal::{
    PrincipalState, principal_container_grant_root, principal_member_envelopes_root,
    principal_membership_root, principal_projection_root, principal_state_payload_ciphertext_hash,
};
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{
    ML_KEM1024_PUBLIC_KEY_BYTES, ML_KEM1024_SECRET_KEY_BYTES, ml_dsa87_sign, ml_dsa87_verify,
};
use zeroize::Zeroizing;

pub use super::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, InitialGroupPolicyInput, InitialOrgPolicyInput,
    OrgDirectorySuccessorInput, RemoveGroupMemberInput, build_add_group_member_policy,
    build_initial_group_policy, build_initial_organization_policy,
    build_organization_directory_successor_policy, build_remove_group_member_policy,
    build_revoke_group_container_grant_policy, build_rotate_group_key_policy,
    build_set_group_container_grant_policy,
};
pub use super::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, OrganizationAuthorityDescriptor,
    PrincipalGrantEntry, PrincipalHeadRef, PrincipalMemberEnvelope, PrincipalPolicyMutationAck,
    PrincipalProjectionEntry, PrincipalSigner, SignedPrincipalPolicyOutput,
    build_projection_member, encode_organization_authority_descriptor,
    parse_organization_authority_descriptor,
};
use super::wire::{req_array, req_non_empty_str, req_obj, req_str, req_u64};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::{SyncError, artifact_from_json, hex_lower, is_sha256_hex};

const ML_KEM1024_PK_OFFSET_IN_SK: usize = 1536;

/// Wraps a principal's ML-KEM-1024 secret key for all target members, sorted by `userId`.
///
/// `members` are the entries of the policy that carries the key. They may name more
/// users than `targets`.
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] for a target that `checkpoints` is past,
/// [`SyncError::Protocol`] for one that this device has not verified,
/// [`SyncError::Keying`] for one whose devices belong to another identity than its
/// entry commits to, and [`SyncError::Crypto`] or [`SyncError::Port`] if wrapping
/// or RNG fails.
pub fn wrap_principal_secret_for_members<R: RngPort + ?Sized>(
    rng: &mut R,
    principal_secret_key: &[u8],
    members: &[PrincipalProjectionEntry],
    targets: &[MemberEncryptionTarget],
    checkpoints: &RecipientCheckpoints,
) -> Result<Vec<PrincipalMemberEnvelope>, SyncError> {
    if principal_secret_key.len() != ML_KEM1024_SECRET_KEY_BYTES {
        return Err(SyncError::Crypto(format!(
            "principal secret key must be {ML_KEM1024_SECRET_KEY_BYTES} bytes"
        )));
    }
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let mut ordered: Vec<&MemberEncryptionTarget> = targets.iter().collect();
    tearleads_core::canonical::sort_stable_by(&mut ordered, |a, b| {
        compare_canonical_strings(&a.user_id, &b.user_id)
    });
    let mut seeds = Vec::with_capacity(ordered.len());
    let mut seen_users = tearleads_core::canonical::StringSet::new();
    for target in &ordered {
        if !seen_users.insert_str(target.user_id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "duplicate member encryption target '{}'",
                target.user_id
            )));
        }
        if target.user_key_epoch < 1 || !is_sha256_hex(&target.user_device_state_hash) {
            return Err(SyncError::protocol(
                "invalid member encryption target epoch or device state hash",
            ));
        }
        let member = members
            .iter()
            .find(|member| member.user_id == target.user_id)
            .ok_or_else(|| {
                SyncError::protocol("a key can only be wrapped for a member of the policy")
            })?;
        checkpoints.check_member(member, &target.user_device_state_hash)?;
        let mut seed = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *seed)?;
        seeds.push(seed);
    }
    let recipients: Vec<DekRecipient<'_>> = ordered
        .iter()
        .zip(&seeds)
        .map(|(t, s)| DekRecipient {
            public_key: &t.public_key,
            encapsulation_seed: &**s,
        })
        .collect();
    let wrapped = wrap_dek(principal_secret_key, &recipients)
        .map_err(|e| SyncError::Crypto(format!("failed to wrap principal secret key: {e}")))?;
    Ok(ordered
        .into_iter()
        .zip(wrapped)
        .map(|(t, w)| PrincipalMemberEnvelope {
            user_id: t.user_id.clone(),
            user_device_state_hash: t.user_device_state_hash.clone(),
            user_key_epoch: t.user_key_epoch,
            member_key_fingerprint: w.key_fingerprint,
            kem_cipher_text: encode_canonical_base64(&w.kem_ciphertext),
            wrapped_key: encode_canonical_base64(&w.wrapped_key),
        })
        .collect())
}

/// Unwraps a principal's ML-KEM-1024 secret key from `envelopes` using
/// `member_secret_key` and verifies its embedded public key matches
/// `expected_public_key_b64`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if decryption fails or keys mismatch.
pub fn unwrap_principal_secret_with_key(
    envelopes: &[PrincipalMemberEnvelope],
    member_secret_key: &[u8],
    expected_public_key_b64: &str,
) -> Result<Zeroizing<Vec<u8>>, SyncError> {
    let mut decoded = Vec::with_capacity(envelopes.len());
    for env in envelopes {
        let ct = decode_canonical_base64(&env.kem_cipher_text)
            .ok_or_else(|| SyncError::crypto("invalid base64 in envelope kemCipherText"))?;
        let wk = decode_canonical_base64(&env.wrapped_key)
            .ok_or_else(|| SyncError::crypto("invalid base64 in envelope wrappedKey"))?;
        decoded.push((env.member_key_fingerprint.as_str(), ct, wk));
    }
    let refs: Vec<WrappedDekRef<'_>> = decoded
        .iter()
        .map(|(fp, ct, wk)| WrappedDekRef {
            key_fingerprint: fp,
            kem_ciphertext: ct,
            wrapped_key: wk,
        })
        .collect();
    let secret = unwrap_dek(refs, member_secret_key)
        .map_err(|e| SyncError::Crypto(format!("failed to unwrap principal secret key: {e}")))?;
    if !principal_secret_matches_public_key(&secret, expected_public_key_b64) {
        return Err(SyncError::Crypto(
            "unwrapped principal secret key does not match signed encapsulationPublicKey"
                .to_owned(),
        ));
    }
    Ok(secret)
}

fn principal_secret_matches_public_key(secret_key: &[u8], expected_public_key_b64: &str) -> bool {
    if secret_key.len() != ML_KEM1024_SECRET_KEY_BYTES {
        return false;
    }
    let Some(expected_pk) = decode_canonical_base64(expected_public_key_b64) else {
        return false;
    };
    secret_key
        .get(ML_KEM1024_PK_OFFSET_IN_SK..ML_KEM1024_PK_OFFSET_IN_SK + ML_KEM1024_PUBLIC_KEY_BYTES)
        .is_some_and(|pk| pk == expected_pk.as_slice())
}

/// Low-level input to [`sign_principal_policy_request`].
#[derive(Debug, Clone)]
pub struct SignPrincipalPolicyInput<'a> {
    /// `"group"` or `"organization"`.
    pub principal_type: &'a str,
    /// Principal ID.
    pub principal_id: &'a str,
    /// Policy version (`>= 1`).
    pub version: u64,
    /// Previous state hash (`None` for version 1).
    pub prev_state_hash: Option<&'a str>,
    /// Key epoch (`>= 1`).
    pub key_epoch: u64,
    /// Canonical base64 ML-KEM-1024 public key.
    pub encapsulation_public_key: &'a str,
    /// 64-char hex SHA-256 of the ML-KEM-1024 public key.
    pub key_fingerprint: &'a str,
    /// Encrypted payload ciphertext string.
    pub payload_ciphertext: &'a str,
    /// Optional authorizing external group head.
    pub external_authority: Option<&'a PrincipalHeadRef>,
    /// Canonical ISO-8601 `signedAt` timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`).
    pub signed_at: &'a str,
    /// Projection members (sorted canonically by `userId`).
    pub projection: &'a [PrincipalProjectionEntry],
    /// Container grants (sorted canonically by `containerId`).
    pub grants: &'a [PrincipalGrantEntry],
    /// Member key envelopes (sorted canonically by `userId`).
    pub member_envelopes: &'a [PrincipalMemberEnvelope],
    /// Optional container mutations carried atomically with a group policy commit.
    pub container_mutations: Option<&'a [Value]>,
}

/// Computes all five cryptographic roots via `tearleads-core`, normalizes the
/// unsigned `PrincipalState`, signs its canonical frame with ML-DSA-87, and
/// returns the wire `PutPrincipalPolicyRequest` JSON plus its verified head.
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] if the signer's device has verified a newer
/// state than the one this follows, and [`SyncError`] if inputs fail
/// canonicalization, projection/envelope 1:1 membership checks, root computation,
/// or signing.
pub fn sign_principal_policy_request<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &SignPrincipalPolicyInput<'_>,
    principal_secret_key: Option<Zeroizing<Vec<u8>>>,
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    signer.checkpoints.check_principal(
        input.principal_type,
        input.principal_id,
        input.version.saturating_sub(1),
        input.prev_state_hash.unwrap_or_default(),
    )?;
    assert_envelopes_match_projection(input.projection, input.member_envelopes)?;
    let (proj_json, grants_json, envs_json, roots) = compute_policy_collection_roots(
        input.projection,
        input.grants,
        input.member_envelopes,
        input.payload_ciphertext,
    )?;
    let signer_fp = hex_lower(&sha256_bytes(signer.signing_public_key));
    let mut state_val = crate::json_obj! {
            "principalType": input.principal_type,
            "principalId": input.principal_id,
            "version": input.version,
            "prevStateHash": input.prev_state_hash,
            "keyEpoch": input.key_epoch,
            "encapsulationPublicKey": input.encapsulation_public_key,
            "keyFingerprint": input.key_fingerprint,
            "membershipMode": "projection",
            "membershipRoot": roots.membership_root,
            "memberEnvelopesRoot": roots.member_envelopes_root,
            "projectionRoot": roots.projection_root,
            "grantRoot": roots.grant_root,
            "payloadCiphertextHash": roots.payload_ciphertext_hash,
            "memberCount": input.projection.len(),
            "grantCount": input.grants.len(),
            "externalAuthority": input.external_authority.map_or(Value::Null, PrincipalHeadRef::to_json),
            "signedAt": input.signed_at,
            "signerDeviceId": signer.device_id,
            "signerUserId": signer.user_id,
            "signerUserKeyFingerprint": signer_fp,
    };
    let st_art = artifact_from_json(&state_val)?;
    let (frame, state_hash) = read_artifact(Some(&st_art), "state", |val| {
        let st = PrincipalState::normalize(val)?;
        Ok((st.frame(), hex_lower(&st.hash())))
    })??;
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let sig = ml_dsa87_sign(&frame, signer.signing_secret_key, &*hedge, &[], false)?;
    if !ml_dsa87_verify(&sig, &frame, signer.signing_public_key, &[]) {
        return Err(SyncError::crypto(
            "principal policy signing keypair mismatch",
        ));
    }
    if let Some(obj) = state_val.as_object_mut() {
        obj.insert(
            "signature".to_owned(),
            Value::String(encode_canonical_base64(&sig)),
        );
    }
    let mut request_json = crate::json_obj! {
            "state": state_val,
            "encryptedPayload": crate::json_obj! { "ciphertext": input.payload_ciphertext },
            "projection": proj_json,
            "grants": grants_json,
            "memberEnvelopes": envs_json,
    };
    if let Some(mutations) = input.container_mutations
        && let Some(obj) = request_json.as_object_mut()
    {
        obj.insert(
            "containerMutations".to_owned(),
            Value::Array(mutations.to_vec()),
        );
    }
    Ok(SignedPrincipalPolicyOutput {
        head: PrincipalHeadRef {
            principal_type: input.principal_type.to_owned(),
            principal_id: input.principal_id.to_owned(),
            version: input.version,
            key_epoch: input.key_epoch,
            state_hash,
            key_fingerprint: input.key_fingerprint.to_owned(),
        },
        request_json,
        principal_secret_key,
    })
}

pub(super) struct PolicyCollectionRoots {
    pub(super) membership_root: String,
    pub(super) projection_root: String,
    pub(super) grant_root: String,
    pub(super) member_envelopes_root: String,
    pub(super) payload_ciphertext_hash: String,
}

pub(super) fn compute_policy_collection_roots(
    projection_in: &[PrincipalProjectionEntry],
    grants_in: &[PrincipalGrantEntry],
    envelopes_in: &[PrincipalMemberEnvelope],
    payload_ciphertext: &str,
) -> Result<(Value, Value, Value, PolicyCollectionRoots), SyncError> {
    let mut projection = projection_in.to_vec();
    tearleads_core::canonical::sort_stable_by(&mut projection, |a, b| {
        compare_canonical_strings(&a.user_id, &b.user_id)
    });
    let mut grants = grants_in.to_vec();
    tearleads_core::canonical::sort_stable_by(&mut grants, |a, b| {
        compare_canonical_strings(&a.container_id, &b.container_id)
    });
    let mut envelopes = envelopes_in.to_vec();
    tearleads_core::canonical::sort_stable_by(&mut envelopes, |a, b| {
        compare_canonical_strings(&a.user_id, &b.user_id)
    });

    let members_json = Value::Array(
        projection
            .iter()
            .map(|m| crate::json_obj! { "userId": &m.user_id })
            .collect(),
    );
    let proj_json = Value::Array(
        projection
            .iter()
            .map(PrincipalProjectionEntry::to_json)
            .collect(),
    );
    let grants_json = Value::Array(grants.iter().map(PrincipalGrantEntry::to_json).collect());
    let envs_json = Value::Array(
        envelopes
            .iter()
            .map(PrincipalMemberEnvelope::to_json)
            .collect(),
    );

    let m_art = artifact_from_json(&members_json)?;
    let p_art = artifact_from_json(&proj_json)?;
    let g_art = artifact_from_json(&grants_json)?;
    let e_art = artifact_from_json(&envs_json)?;
    let roots = PolicyCollectionRoots {
        membership_root: hex_lower(&read_artifact(
            Some(&m_art),
            "members",
            principal_membership_root,
        )??),
        projection_root: hex_lower(&read_artifact(
            Some(&p_art),
            "projection",
            principal_projection_root,
        )??),
        grant_root: hex_lower(&read_artifact(
            Some(&g_art),
            "grants",
            principal_container_grant_root,
        )??),
        member_envelopes_root: hex_lower(&read_artifact(
            Some(&e_art),
            "memberEnvelopes",
            principal_member_envelopes_root,
        )??),
        payload_ciphertext_hash: hex_lower(&principal_state_payload_ciphertext_hash(
            payload_ciphertext,
        )),
    };
    Ok((proj_json, grants_json, envs_json, roots))
}

/// Computes the expected [`PrincipalHeadRef`] directly from an authored
/// `PutPrincipalPolicyRequest` JSON object via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the request state is malformed.
pub fn compute_authored_policy_head(policy_request: &Value) -> Result<PrincipalHeadRef, SyncError> {
    let obj = req_obj(policy_request, "authored_policy_request")?;
    let state = obj
        .get("state")
        .ok_or_else(|| SyncError::protocol("authored policy request missing state"))?;
    let st_obj = req_obj(state, "authored_policy_request.state")?;
    let st_art = artifact_from_json(state)?;
    let state_hash = read_artifact(Some(&st_art), "state", |val| {
        Ok(hex_lower(&PrincipalState::normalize(val)?.hash()))
    })??;
    Ok(PrincipalHeadRef {
        principal_type: req_str(st_obj, "principalType", "authored_policy.state")?,
        principal_id: req_non_empty_str(st_obj, "principalId", "authored_policy.state")?,
        version: req_u64(st_obj, "version", "authored_policy.state")?,
        key_epoch: req_u64(st_obj, "keyEpoch", "authored_policy.state")?,
        state_hash,
        key_fingerprint: req_non_empty_str(st_obj, "keyFingerprint", "authored_policy.state")?,
    })
}

/// Verifies a server `PrincipalPolicyMutationResponse` against the exact
/// authored `PutPrincipalPolicyRequest`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the server's acknowledged head disagrees.
pub fn assert_principal_policy_mutation_receipt(
    authored_request: &Value,
    response_json: &Value,
) -> Result<PrincipalPolicyMutationAck, SyncError> {
    let expected = compute_authored_policy_head(authored_request)?;
    let ctx = "principal_policy_mutation_response";
    let root = req_obj(response_json, ctx)?;
    let created_at = req_str(root, "createdAt", ctx)?;
    let head = PrincipalHeadRef::from_json(
        root.get("head")
            .ok_or_else(|| SyncError::protocol("policy mutation response missing head"))?,
    )?;
    let container_mutations = req_array(root, "containerMutations", ctx)?.to_vec();
    if head != expected {
        return Err(SyncError::protocol(
            "principal policy mutation receipt head disagreed with authored request",
        ));
    }
    Ok(PrincipalPolicyMutationAck {
        created_at,
        head,
        container_mutations,
    })
}

fn collect_unique_user_ids<'a>(
    ids: impl IntoIterator<Item = &'a str>,
    label: &str,
) -> Result<StringSet, SyncError> {
    let mut set = StringSet::new();
    for id in ids {
        if !set.insert(id.to_owned()) {
            return Err(SyncError::Protocol(format!(
                "duplicate userId '{id}' in {label}"
            )));
        }
    }
    Ok(set)
}

pub(super) fn assert_targets_match_projection(
    projection: &[PrincipalProjectionEntry],
    targets: &[MemberEncryptionTarget],
) -> Result<(), SyncError> {
    let proj_ids = collect_unique_user_ids(
        projection.iter().map(|m| m.user_id.as_str()),
        "principal projection",
    )?;
    let target_ids = collect_unique_user_ids(
        targets.iter().map(|t| t.user_id.as_str()),
        "member encryption targets",
    )?;
    if proj_ids != target_ids {
        return Err(SyncError::protocol(
            "member encryption targets must match principal projection users 1:1",
        ));
    }
    Ok(())
}

fn assert_envelopes_match_projection(
    projection: &[PrincipalProjectionEntry],
    envelopes: &[PrincipalMemberEnvelope],
) -> Result<(), SyncError> {
    let proj_ids = collect_unique_user_ids(
        projection.iter().map(|m| m.user_id.as_str()),
        "principal projection",
    )?;
    let env_ids = collect_unique_user_ids(
        envelopes.iter().map(|e| e.user_id.as_str()),
        "member key envelopes",
    )?;
    if proj_ids != env_ids {
        return Err(SyncError::protocol(
            "member key envelopes must match principal projection users 1:1",
        ));
    }
    Ok(())
}
