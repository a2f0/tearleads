//! Core principal policy signing and server commit receipt verification.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::{StringSet, compare_canonical_strings};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::principal::{
    PrincipalState, principal_container_grant_root, principal_member_envelopes_root,
    principal_membership_root, principal_projection_root, principal_state_payload_ciphertext_hash,
};
use tearleads_core::keying::{JsValue, KeyingResult, read_artifact};
use tearleads_core::pqc::{ml_dsa87_sign, ml_dsa87_verify};
use zeroize::Zeroizing;

#[path = "org/policy_parse.rs"]
pub(crate) mod parse;

pub use self::parse::{
    AuthoredPolicyRequestRef, PolicyMutationResponseWire, compute_authored_policy_head,
};
pub use super::policy_member_keys::{
    unwrap_principal_secret_with_key, wrap_principal_secret_for_members,
};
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
use crate::sync::{SyncError, artifact_from_json, hex_lower};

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

impl<'a> SignPrincipalPolicyInput<'a> {
    /// The first policy of a principal, without grants. It has no key yet, and signing
    /// refuses it until it has one.
    pub(crate) const fn first(
        principal_type: &'a str,
        principal_id: &'a str,
        payload_ciphertext: &'a str,
        projection: &'a [PrincipalProjectionEntry],
        signed_at: &'a str,
    ) -> Self {
        Self {
            principal_type,
            principal_id,
            version: 1,
            prev_state_hash: None,
            key_epoch: 0,
            encapsulation_public_key: "",
            key_fingerprint: "",
            payload_ciphertext,
            external_authority: None,
            signed_at,
            projection,
            grants: &[],
            member_envelopes: &[],
            container_mutations: None,
        }
    }

    /// The policy after `current`, with the same key, payload, members and grants.
    pub(super) fn after(
        principal_type: &'a str,
        current: &'a CurrentPrincipalPolicySnapshot,
        signed_at: &'a str,
    ) -> Self {
        Self {
            principal_type,
            principal_id: &current.head.principal_id,
            version: current.head.version + 1,
            prev_state_hash: Some(&current.head.state_hash),
            key_epoch: current.head.key_epoch,
            encapsulation_public_key: &current.encapsulation_public_key,
            key_fingerprint: &current.head.key_fingerprint,
            payload_ciphertext: &current.payload_ciphertext,
            external_authority: None,
            signed_at,
            projection: &current.projection,
            grants: &current.grants,
            member_envelopes: &current.member_envelopes,
            container_mutations: None,
        }
    }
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
    assert_users_match_projection(
        input.projection,
        input.member_envelopes.iter().map(|e| e.user_id.as_str()),
        "member key envelopes",
    )?;
    let lists = compute_policy_collections(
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
        "membershipRoot": lists.membership_root,
        "memberEnvelopesRoot": lists.member_envelopes_root,
        "projectionRoot": lists.projection_root,
        "grantRoot": lists.grant_root,
        "payloadCiphertextHash": lists.payload_ciphertext_hash,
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
        "projection": lists.projection,
        "grants": lists.grants,
        "memberEnvelopes": lists.member_envelopes,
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

/// The lists of a policy, each in canonical order, and what its signed state says of them.
pub(super) struct PolicyCollections {
    pub(super) projection: Value,
    pub(super) grants: Value,
    pub(super) member_envelopes: Value,
    pub(super) membership_root: String,
    pub(super) projection_root: String,
    pub(super) grant_root: String,
    pub(super) member_envelopes_root: String,
    pub(super) payload_ciphertext_hash: String,
}

pub(super) fn compute_policy_collections(
    projection: &[PrincipalProjectionEntry],
    grants: &[PrincipalGrantEntry],
    envelopes: &[PrincipalMemberEnvelope],
    payload_ciphertext: &str,
) -> Result<PolicyCollections, SyncError> {
    let (_, membership_root) = list_and_root(
        projection,
        |member| &member.user_id,
        |member| crate::json_obj! { "userId": &member.user_id },
        "members",
        principal_membership_root,
    )?;
    let (projection, projection_root) = list_and_root(
        projection,
        |member| &member.user_id,
        PrincipalProjectionEntry::to_json,
        "projection",
        principal_projection_root,
    )?;
    let (grants, grant_root) = list_and_root(
        grants,
        |grant| &grant.container_id,
        PrincipalGrantEntry::to_json,
        "grants",
        principal_container_grant_root,
    )?;
    let (member_envelopes, member_envelopes_root) = list_and_root(
        envelopes,
        |envelope| &envelope.user_id,
        PrincipalMemberEnvelope::to_json,
        "memberEnvelopes",
        principal_member_envelopes_root,
    )?;
    Ok(PolicyCollections {
        projection,
        grants,
        member_envelopes,
        membership_root,
        projection_root,
        grant_root,
        member_envelopes_root,
        payload_ciphertext_hash: hex_lower(&principal_state_payload_ciphertext_hash(
            payload_ciphertext,
        )),
    })
}

/// `items` as a JSON list in the canonical order of their IDs, and the root of that list.
fn list_and_root<T>(
    items: &[T],
    id: fn(&T) -> &str,
    to_json: fn(&T) -> Value,
    name: &'static str,
    root: for<'t> fn(JsValue<'t>) -> KeyingResult<[u8; 32]>,
) -> Result<(Value, String), SyncError> {
    let mut ordered: Vec<&T> = items.iter().collect();
    tearleads_core::canonical::sort_stable_by(&mut ordered, |a, b| {
        compare_canonical_strings(id(a), id(b))
    });
    let list = Value::Array(ordered.into_iter().map(to_json).collect());
    let root = read_artifact(Some(&artifact_from_json(&list)?), name, root)??;
    Ok((list, hex_lower(&root)))
}

/// Verifies a server `PrincipalPolicyMutationResponse` against the exact
/// authored `PutPrincipalPolicyRequest`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the server's acknowledged head disagrees.
#[inline(never)]
pub fn assert_principal_policy_mutation_receipt(
    authored_request: AuthoredPolicyRequestRef<'_>,
    response: PolicyMutationResponseWire<'_>,
) -> Result<PrincipalPolicyMutationAck, SyncError> {
    let expected = authored_request.expected_head()?;
    let ack = response.parse_ack()?;
    if ack.head != expected {
        return Err(SyncError::protocol(
            "principal policy mutation receipt head disagreed with authored request",
        ));
    }
    Ok(ack)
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
    assert_users_match_projection(
        projection,
        targets.iter().map(|t| t.user_id.as_str()),
        "member encryption targets",
    )
}

/// Checks that `user_ids`, which are called `label`, are those of `projection`, each once.
fn assert_users_match_projection<'a>(
    projection: &[PrincipalProjectionEntry],
    user_ids: impl Iterator<Item = &'a str>,
    label: &str,
) -> Result<(), SyncError> {
    let members = collect_unique_user_ids(
        projection.iter().map(|m| m.user_id.as_str()),
        "principal projection",
    )?;
    if collect_unique_user_ids(user_ids, label)? != members {
        return Err(SyncError::Protocol(format!(
            "{label} must match principal projection users 1:1"
        )));
    }
    Ok(())
}
