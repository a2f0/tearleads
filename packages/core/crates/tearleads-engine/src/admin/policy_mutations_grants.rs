//! Group container-grant policy mutations and organization directory successor builders.

use tearleads_client::ports::RngPort;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;

use super::policy_mutations::{
    SignPrincipalPolicyInput, assert_targets_match_projection, sign_principal_policy_request,
    wrap_principal_secret_for_members,
};
use super::policy_mutations_ops::{
    GroupPolicyUpdateContext, build_rotated_group_policy, generate_principal_kem, resolve_ext_auth,
};
use super::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, OrganizationAuthorityDescriptor,
    PrincipalGrantEntry, PrincipalMemberEnvelope, PrincipalProjectionEntry, PrincipalSigner,
    SignedPrincipalPolicyOutput, encode_organization_authority_descriptor,
};
use crate::sync::{SyncError, hex_lower};

/// Inputs for [`build_organization_directory_successor_policy`].
#[derive(Clone)]
pub struct OrgDirectorySuccessorInput<'a> {
    /// Verified current organization policy snapshot.
    pub current: &'a CurrentPrincipalPolicySnapshot,
    /// Next v2 authority descriptor (updated `groupHeads`).
    pub next_descriptor: &'a OrganizationAuthorityDescriptor,
    /// Current Admins projection (organization policy must mirror Admins).
    pub admin_projection: &'a [PrincipalProjectionEntry],
    /// Admins' user encryption targets.
    pub admin_targets: &'a [MemberEncryptionTarget],
    /// Canonical ISO-8601 timestamp.
    pub signed_at: &'a str,
}

impl std::fmt::Debug for OrgDirectorySuccessorInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OrgDirectorySuccessorInput")
            .field("organization_id", &self.next_descriptor.organization_id)
            .field("group_heads_len", &self.next_descriptor.group_heads.len())
            .field("admin_count", &self.admin_projection.len())
            .finish()
    }
}

/// Adds or updates a container grant on a group without rotating key material.
///
/// # Errors
/// Returns [`SyncError`] on invalid access level, missing external authority, or signing failure.
pub fn build_set_group_container_grant_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    context: &GroupPolicyUpdateContext<'_>,
    container_id: &str,
    access_level: &str,
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    if !matches!(access_level, "read" | "write" | "admin") {
        return Err(SyncError::Protocol(format!(
            "invalid grant access level '{access_level}'"
        )));
    }
    let cur = context.current;
    let ext_auth = resolve_ext_auth(cur, signer.user_id, context.external_authority)?;
    let mut grants: Vec<PrincipalGrantEntry> = cur
        .grants
        .iter()
        .filter(|g| g.container_id != container_id)
        .cloned()
        .collect();
    grants.push(PrincipalGrantEntry {
        container_id: container_id.to_owned(),
        access_level: access_level.to_owned(),
    });
    sign_principal_policy_request(
        rng,
        signer,
        &SignPrincipalPolicyInput {
            principal_type: "group",
            principal_id: &cur.head.principal_id,
            version: cur.head.version + 1,
            prev_state_hash: Some(&cur.head.state_hash),
            key_epoch: cur.head.key_epoch,
            encapsulation_public_key: &cur.encapsulation_public_key,
            key_fingerprint: &cur.head.key_fingerprint,
            payload_ciphertext: &cur.payload_ciphertext,
            external_authority: ext_auth,
            signed_at: context.signed_at,
            projection: &cur.projection,
            grants: &grants,
            member_envelopes: &cur.member_envelopes,
            container_mutations: context.container_mutations,
        },
        None,
    )
}

/// Revokes a container grant from a group and rotates the group's ML-KEM-1024 key epoch.
///
/// # Errors
/// Returns [`SyncError`] on missing external authority or crypto failure.
pub fn build_revoke_group_container_grant_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    context: &GroupPolicyUpdateContext<'_>,
    revoked_container_id: &str,
    current_member_targets: &[MemberEncryptionTarget],
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    let next_grants: Vec<PrincipalGrantEntry> = context
        .current
        .grants
        .iter()
        .filter(|g| g.container_id != revoked_container_id)
        .cloned()
        .collect();
    build_rotated_group_policy(
        rng,
        signer,
        context,
        &context.current.projection,
        &next_grants,
        current_member_targets,
    )
}

/// Builds and signs the organization's successor directory policy.
///
/// # Errors
/// Returns [`SyncError`] if `admin_projection` is invalid, descriptor encoding fails, or crypto fails.
pub fn build_organization_directory_successor_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &OrgDirectorySuccessorInput<'_>,
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    if input.admin_projection.is_empty() || input.admin_projection.iter().any(|m| m.role != "admin")
    {
        return Err(SyncError::Protocol(
            "organization policy must mirror a non-empty Admins projection".to_owned(),
        ));
    }
    assert_targets_match_projection(input.admin_projection, input.admin_targets)?;
    let payload_ct = encode_organization_authority_descriptor(input.next_descriptor)?;
    let cur = input.current;
    let same_admins = cur.projection.len() == input.admin_projection.len()
        && cur
            .projection
            .iter()
            .all(|m| input.admin_projection.contains(m));
    let epochs_match = !has_stale_member_envelope_epoch(&cur.member_envelopes, input.admin_targets);
    let (key_epoch, pk_b64, key_fp, envelopes, new_sk) = if same_admins && epochs_match {
        (
            cur.head.key_epoch,
            cur.encapsulation_public_key.clone(),
            cur.head.key_fingerprint.clone(),
            cur.member_envelopes.clone(),
            None,
        )
    } else {
        let (pk, sk) = generate_principal_kem(rng)?;
        let envs = wrap_principal_secret_for_members(rng, &sk, input.admin_targets)?;
        (
            cur.head.key_epoch + 1,
            encode_canonical_base64(&pk),
            hex_lower(&sha256_bytes(&pk)),
            envs,
            Some(sk),
        )
    };
    sign_principal_policy_request(
        rng,
        signer,
        &SignPrincipalPolicyInput {
            principal_type: "organization",
            principal_id: &input.next_descriptor.organization_id,
            version: cur.head.version + 1,
            prev_state_hash: Some(&cur.head.state_hash),
            key_epoch,
            encapsulation_public_key: &pk_b64,
            key_fingerprint: &key_fp,
            payload_ciphertext: &payload_ct,
            external_authority: None,
            signed_at: input.signed_at,
            projection: input.admin_projection,
            grants: &[],
            member_envelopes: &envelopes,
            container_mutations: None,
        },
        new_sk,
    )
}

pub(super) fn has_stale_member_envelope_epoch(
    envelopes: &[PrincipalMemberEnvelope],
    targets: &[MemberEncryptionTarget],
) -> bool {
    envelopes.iter().any(|env| {
        targets
            .iter()
            .find(|t| t.user_id == env.user_id)
            .is_some_and(|t| {
                let fp = hex_lower(&sha256_bytes(&t.public_key));
                t.user_key_epoch != env.user_key_epoch || fp != env.member_key_fingerprint
            })
    })
}
