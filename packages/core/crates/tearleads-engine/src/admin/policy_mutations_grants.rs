//! Group container-grant policy mutations and organization directory successor builders.

use tearleads_client::ports::RngPort;

use super::policy_member_keys::members_with_an_older_key;
use super::policy_mutations::{
    SignPrincipalPolicyInput, assert_targets_match_projection, sign_principal_policy_request,
};
use super::policy_mutations_ops::{
    GroupPolicyUpdateContext, OrgDirectorySuccessorInput, build_rotated_group_policy,
    resolve_ext_auth, sign_policy_with_new_key, wrap_current_key_for_added,
};
use super::policy_types::{
    MemberEncryptionTarget, PrincipalGrantEntry, PrincipalSigner, SignedPrincipalPolicyOutput,
    encode_organization_authority_descriptor,
};
use crate::sync::SyncError;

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
            external_authority: ext_auth,
            grants: &grants,
            container_mutations: context.container_mutations,
            ..SignPrincipalPolicyInput::after("group", cur, context.signed_at)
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
/// Returns [`SyncError::RecipientBehind`] if `admin_targets` names an admin by older
/// devices than the signer's device has verified, and [`SyncError`] if
/// `admin_projection` is invalid, descriptor encoding fails, or crypto fails.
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
    let nobody_left = cur
        .projection
        .iter()
        .all(|m| input.admin_projection.contains(m));
    let keeps_key = nobody_left
        && members_with_an_older_key(cur, input.admin_targets, &signer.checkpoints)?.is_empty();
    let current_key_envelopes = if !keeps_key {
        None
    } else if cur.projection.len() == input.admin_projection.len() {
        Some(cur.member_envelopes.clone())
    } else {
        let added: Vec<MemberEncryptionTarget> = input
            .admin_targets
            .iter()
            .filter(|t| cur.projection.iter().all(|m| m.user_id != t.user_id))
            .cloned()
            .collect();
        wrap_current_key_for_added(
            rng,
            signer,
            cur,
            input.signer_encryption_secret_key,
            input.admin_projection,
            &added,
        )?
    };
    let next = SignPrincipalPolicyInput {
        principal_id: &input.next_descriptor.organization_id,
        payload_ciphertext: &payload_ct,
        projection: input.admin_projection,
        grants: &[],
        ..SignPrincipalPolicyInput::after("organization", cur, input.signed_at)
    };
    let Some(envelopes) = current_key_envelopes else {
        return sign_policy_with_new_key(rng, signer, &next, input.admin_targets);
    };
    sign_principal_policy_request(
        rng,
        signer,
        &SignPrincipalPolicyInput {
            member_envelopes: &envelopes,
            ..next
        },
        None,
    )
}
