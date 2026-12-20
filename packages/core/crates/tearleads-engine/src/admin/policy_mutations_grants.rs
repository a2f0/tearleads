//! Group container-grant policy mutations and organization directory successor builders.

use tearleads_client::ports::RngPort;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;

use super::policy_mutations::{
    SignPrincipalPolicyInput, assert_targets_match_projection, sign_principal_policy_request,
    unwrap_principal_secret_with_key, wrap_principal_secret_for_members,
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
    /// The signer's ML-KEM-1024 secret key, to keep the organization key when
    /// the only change is an added admin. Without it the key is rotated.
    pub signer_encryption_secret_key: Option<&'a [u8]>,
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
        return Err(SyncError::protocol(
            "organization policy must mirror a non-empty Admins projection",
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
    let current_key_envelopes = if !epochs_match {
        None
    } else if same_admins {
        Some(cur.member_envelopes.clone())
    } else {
        wrap_current_key_for_added_admins(rng, signer, input)?
    };
    let (key_epoch, pk_b64, key_fp, envelopes, new_sk) =
        if let Some(envelopes) = current_key_envelopes {
            (
                cur.head.key_epoch,
                cur.encapsulation_public_key.clone(),
                cur.head.key_fingerprint.clone(),
                envelopes,
                None,
            )
        } else {
            let (pk, sk) = generate_principal_kem(rng)?;
            let envs = wrap_principal_secret_for_members(
                rng,
                &sk,
                input.admin_projection,
                input.admin_targets,
                &signer.checkpoints,
            )?;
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

/// Wraps the organization's current key for admins who joined, or returns `None`
/// when an admin left or the signer cannot open the key, so it must be rotated.
fn wrap_current_key_for_added_admins<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &OrgDirectorySuccessorInput<'_>,
) -> Result<Option<Vec<PrincipalMemberEnvelope>>, SyncError> {
    let cur = input.current;
    let only_grew = cur
        .projection
        .iter()
        .all(|m| input.admin_projection.contains(m));
    let Some(secret) = input
        .signer_encryption_secret_key
        .filter(|_| only_grew)
        .and_then(|sk| {
            unwrap_principal_secret_with_key(
                &cur.member_envelopes,
                sk,
                &cur.encapsulation_public_key,
            )
            .ok()
        })
    else {
        return Ok(None);
    };
    let added: Vec<MemberEncryptionTarget> = input
        .admin_targets
        .iter()
        .filter(|t| cur.projection.iter().all(|m| m.user_id != t.user_id))
        .cloned()
        .collect();
    let mut envelopes = cur.member_envelopes.clone();
    envelopes.append(&mut wrap_principal_secret_for_members(
        rng,
        &secret,
        input.admin_projection,
        &added,
        &signer.checkpoints,
    )?);
    Ok(Some(envelopes))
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
