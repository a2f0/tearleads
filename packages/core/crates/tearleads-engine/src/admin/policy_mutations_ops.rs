//! High-level principal policy authoring builders for groups and organizations.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;
use zeroize::Zeroizing;

use super::policy_member_keys::members_with_an_older_key;
use super::policy_mutations::{
    SignPrincipalPolicyInput, assert_targets_match_projection, sign_principal_policy_request,
    unwrap_principal_secret_with_key, wrap_principal_secret_for_members,
};
pub use super::policy_mutations_grants::{
    OrgDirectorySuccessorInput, build_organization_directory_successor_policy,
    build_revoke_group_container_grant_policy, build_set_group_container_grant_policy,
};
use super::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, OrganizationAuthorityDescriptor,
    PrincipalGrantEntry, PrincipalHeadRef, PrincipalMemberEnvelope, PrincipalProjectionEntry,
    PrincipalSigner, SignedPrincipalPolicyOutput, encode_organization_authority_descriptor,
};
use crate::sync::{SyncError, hex_lower};

/// Inputs for [`build_initial_group_policy`].
#[derive(Debug, Clone)]
pub struct InitialGroupPolicyInput<'a> {
    /// Fresh group UUID.
    pub group_id: &'a str,
    /// Encoded/encrypted group metadata payload ciphertext.
    pub payload_ciphertext: &'a str,
    /// Initial projection members.
    pub initial_projection: &'a [PrincipalProjectionEntry],
    /// Initial member encryption targets corresponding to `initial_projection`.
    pub initial_member_targets: &'a [MemberEncryptionTarget],
    /// Optional initial container grants.
    pub initial_grants: &'a [PrincipalGrantEntry],
    /// Optional external authority head.
    pub external_authority: Option<&'a PrincipalHeadRef>,
    /// Canonical ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`).
    pub signed_at: &'a str,
}

/// Inputs for [`build_initial_organization_policy`].
#[derive(Debug, Clone)]
pub struct InitialOrgPolicyInput<'a> {
    /// Fresh organization UUID.
    pub organization_id: &'a str,
    /// Reserved Admins group ID.
    pub admin_group_id: &'a str,
    /// Reserved Members group ID.
    pub member_group_id: &'a str,
    /// Initial group heads included in the v2 directory descriptor.
    pub group_heads: &'a [PrincipalHeadRef],
    /// Founding admin projection member.
    pub founder_projection: &'a PrincipalProjectionEntry,
    /// Founding admin user encryption target.
    pub founder_target: &'a MemberEncryptionTarget,
    /// Canonical ISO-8601 timestamp.
    pub signed_at: &'a str,
}

/// Shared context for successor mutations on an existing group policy.
#[derive(Debug, Clone)]
pub struct GroupPolicyUpdateContext<'a> {
    /// Verified current policy snapshot for the target group.
    pub current: &'a CurrentPrincipalPolicySnapshot,
    /// External authority head (required whenever the signer is not a direct group admin).
    pub external_authority: Option<&'a PrincipalHeadRef>,
    /// Canonical ISO-8601 timestamp.
    pub signed_at: &'a str,
    /// Optional container mutations carried atomically in this policy commit.
    pub container_mutations: Option<&'a [Value]>,
}

/// Inputs for [`build_add_group_member_policy`].
#[derive(Clone)]
pub struct AddGroupMemberInput<'a> {
    /// Existing group context.
    pub context: GroupPolicyUpdateContext<'a>,
    /// New member projection entry to add.
    pub target_member: &'a PrincipalProjectionEntry,
    /// New member's user encryption target.
    pub target_encryption: &'a MemberEncryptionTarget,
    /// Current members' encryption targets (used if a key rotation is required).
    pub current_member_targets: &'a [MemberEncryptionTarget],
    /// Signer's ML-KEM-1024 secret key for unwrapping without rotation.
    pub signer_encryption_secret_key: Option<&'a [u8]>,
}

impl std::fmt::Debug for AddGroupMemberInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AddGroupMemberInput")
            .field("context", &self.context)
            .field("target_member", &self.target_member)
            .field(
                "has_signer_secret",
                &self.signer_encryption_secret_key.is_some(),
            )
            .finish()
    }
}

/// Inputs for [`build_remove_group_member_policy`].
#[derive(Debug, Clone)]
pub struct RemoveGroupMemberInput<'a> {
    /// Existing group context.
    pub context: GroupPolicyUpdateContext<'a>,
    /// User ID being removed from the group.
    pub removed_user_id: &'a str,
    /// Remaining members' encryption targets (for mandatory ML-KEM key rotation).
    pub remaining_member_targets: &'a [MemberEncryptionTarget],
    /// The organization's Admins group, which has to keep an admin.
    pub admin_group_id: &'a str,
}

/// Builds and signs a version-1 initial group policy with a fresh ML-KEM-1024 keypair.
///
/// # Errors
/// Returns [`SyncError`] on invalid inputs, RNG error, or signing failure.
pub fn build_initial_group_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &InitialGroupPolicyInput<'_>,
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    assert_targets_match_projection(input.initial_projection, input.initial_member_targets)?;
    let (pk, sk) = generate_principal_kem(rng)?;
    let envelopes = wrap_principal_secret_for_members(
        rng,
        &sk,
        input.initial_projection,
        input.initial_member_targets,
        &signer.checkpoints,
    )?;
    let pk_b64 = encode_canonical_base64(&pk);
    let key_fp = hex_lower(&sha256_bytes(&pk));
    sign_principal_policy_request(
        rng,
        signer,
        &SignPrincipalPolicyInput {
            principal_type: "group",
            principal_id: input.group_id,
            version: 1,
            prev_state_hash: None,
            key_epoch: 1,
            encapsulation_public_key: &pk_b64,
            key_fingerprint: &key_fp,
            payload_ciphertext: input.payload_ciphertext,
            external_authority: input.external_authority,
            signed_at: input.signed_at,
            projection: input.initial_projection,
            grants: input.initial_grants,
            member_envelopes: &envelopes,
            container_mutations: None,
        },
        Some(sk),
    )
}

/// Builds and signs a version-1 initial organization policy carrying a v2 descriptor.
///
/// # Errors
/// Returns [`SyncError`] on invalid descriptor, RNG error, or signing failure.
pub fn build_initial_organization_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &InitialOrgPolicyInput<'_>,
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    assert_targets_match_projection(
        std::slice::from_ref(input.founder_projection),
        std::slice::from_ref(input.founder_target),
    )?;
    let descriptor = OrganizationAuthorityDescriptor {
        organization_id: input.organization_id.to_owned(),
        admin_group_id: input.admin_group_id.to_owned(),
        member_group_id: input.member_group_id.to_owned(),
        group_heads: input.group_heads.to_vec(),
    };
    let payload_ct = encode_organization_authority_descriptor(&descriptor)?;
    let (pk, sk) = generate_principal_kem(rng)?;
    let envelopes = wrap_principal_secret_for_members(
        rng,
        &sk,
        std::slice::from_ref(input.founder_projection),
        std::slice::from_ref(input.founder_target),
        &signer.checkpoints,
    )?;
    let pk_b64 = encode_canonical_base64(&pk);
    let key_fp = hex_lower(&sha256_bytes(&pk));
    sign_principal_policy_request(
        rng,
        signer,
        &SignPrincipalPolicyInput {
            principal_type: "organization",
            principal_id: input.organization_id,
            version: 1,
            prev_state_hash: None,
            key_epoch: 1,
            encapsulation_public_key: &pk_b64,
            key_fingerprint: &key_fp,
            payload_ciphertext: &payload_ct,
            external_authority: None,
            signed_at: input.signed_at,
            projection: std::slice::from_ref(input.founder_projection),
            grants: &[],
            member_envelopes: &envelopes,
            container_mutations: None,
        },
        Some(sk),
    )
}

/// Adds a user to an existing group (wrapping the existing key when direct admin
/// and every member still has the key it was wrapped for; otherwise rotating the
/// ML-KEM-1024 key epoch).
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] if `current_member_targets` names a member
/// by older devices than the signer's device has verified, and [`SyncError`] if
/// already a member, external authority is missing, or crypto fails.
pub fn build_add_group_member_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &AddGroupMemberInput<'_>,
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    if input.target_encryption.user_id != input.target_member.user_id {
        return Err(SyncError::protocol(
            "target_encryption.user_id must match target_member.user_id",
        ));
    }
    let cur = input.context.current;
    assert_targets_match_projection(&cur.projection, input.current_member_targets)?;
    if cur
        .projection
        .iter()
        .any(|m| m.user_id == input.target_member.user_id)
    {
        return Err(SyncError::protocol("user is already a group member"));
    }
    let mut next_projection = cur.projection.clone();
    next_projection.push(input.target_member.clone());

    let direct_admin = is_direct_admin(&cur.projection, signer.user_id);
    let outdated =
        members_with_an_older_key(cur, input.current_member_targets, &signer.checkpoints)?;
    if direct_admin
        && outdated.is_empty()
        && let Some(signer_sk) = input.signer_encryption_secret_key
        && let Ok(group_sk) = unwrap_principal_secret_with_key(
            &cur.member_envelopes,
            signer_sk,
            &cur.encapsulation_public_key,
        )
    {
        let mut added = wrap_principal_secret_for_members(
            rng,
            &group_sk,
            std::slice::from_ref(input.target_member),
            std::slice::from_ref(input.target_encryption),
            &signer.checkpoints,
        )?;
        let mut envelopes: Vec<PrincipalMemberEnvelope> = cur
            .member_envelopes
            .iter()
            .filter(|e| e.user_id != input.target_member.user_id)
            .cloned()
            .collect();
        envelopes.append(&mut added);
        return sign_principal_policy_request(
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
                external_authority: None,
                signed_at: input.context.signed_at,
                projection: &next_projection,
                grants: &cur.grants,
                member_envelopes: &envelopes,
                container_mutations: input.context.container_mutations,
            },
            None,
        );
    }

    let mut all_targets = input.current_member_targets.to_vec();
    all_targets.push(input.target_encryption.clone());
    build_rotated_group_policy(
        rng,
        signer,
        &input.context,
        &next_projection,
        &cur.grants,
        &all_targets,
    )
}

/// Removes a member from a group, always rotating the ML-KEM-1024 key epoch and
/// refusing to remove a non-member or the last admin of Admins.
///
/// Every other group may lose its last admin, because the organization's admins
/// can change it too. The founder is the only admin that Members ever has.
///
/// # Errors
/// Returns [`SyncError`] on non-member, last-admin refusal, or crypto failure.
pub fn build_remove_group_member_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &RemoveGroupMemberInput<'_>,
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    let cur = input.context.current;
    let next_projection: Vec<PrincipalProjectionEntry> = cur
        .projection
        .iter()
        .filter(|m| m.user_id != input.removed_user_id)
        .cloned()
        .collect();
    if next_projection.len() == cur.projection.len() {
        return Err(SyncError::protocol("user is not a group member"));
    }
    if cur.head.principal_id == input.admin_group_id
        && !next_projection.iter().any(|m| m.role == "admin")
    {
        return Err(SyncError::protocol("cannot remove the last group admin"));
    }
    build_rotated_group_policy(
        rng,
        signer,
        &input.context,
        &next_projection,
        &cur.grants,
        input.remaining_member_targets,
    )
}

/// Rotates a group's ML-KEM-1024 key epoch without changing membership or grants.
///
/// # Errors
/// Returns [`SyncError`] on missing external authority or crypto failure.
pub fn build_rotate_group_key_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    context: &GroupPolicyUpdateContext<'_>,
    current_member_targets: &[MemberEncryptionTarget],
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    build_rotated_group_policy(
        rng,
        signer,
        context,
        &context.current.projection,
        &context.current.grants,
        current_member_targets,
    )
}

pub(super) fn build_rotated_group_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    context: &GroupPolicyUpdateContext<'_>,
    next_projection: &[PrincipalProjectionEntry],
    next_grants: &[PrincipalGrantEntry],
    member_targets: &[MemberEncryptionTarget],
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    assert_targets_match_projection(next_projection, member_targets)?;
    let cur = context.current;
    let ext_auth = resolve_ext_auth(cur, signer.user_id, context.external_authority)?;
    let (pk, sk) = generate_principal_kem(rng)?;
    let envelopes = wrap_principal_secret_for_members(
        rng,
        &sk,
        next_projection,
        member_targets,
        &signer.checkpoints,
    )?;
    let pk_b64 = encode_canonical_base64(&pk);
    let key_fp = hex_lower(&sha256_bytes(&pk));
    sign_principal_policy_request(
        rng,
        signer,
        &SignPrincipalPolicyInput {
            principal_type: "group",
            principal_id: &cur.head.principal_id,
            version: cur.head.version + 1,
            prev_state_hash: Some(&cur.head.state_hash),
            key_epoch: cur.head.key_epoch + 1,
            encapsulation_public_key: &pk_b64,
            key_fingerprint: &key_fp,
            payload_ciphertext: &cur.payload_ciphertext,
            external_authority: ext_auth,
            signed_at: context.signed_at,
            projection: next_projection,
            grants: next_grants,
            member_envelopes: &envelopes,
            container_mutations: context.container_mutations,
        },
        Some(sk),
    )
}

pub(super) fn generate_principal_kem<R: RngPort + ?Sized>(
    rng: &mut R,
) -> Result<(Vec<u8>, Zeroizing<Vec<u8>>), SyncError> {
    let mut seed = Zeroizing::new([0_u8; 64]);
    rng.fill_bytes(&mut *seed)?;
    let (pk, sk) = ml_kem1024_keygen(&*seed)?;
    Ok((pk, Zeroizing::new(sk)))
}

fn is_direct_admin(projection: &[PrincipalProjectionEntry], user_id: &str) -> bool {
    projection
        .iter()
        .any(|m| m.user_id == user_id && m.role == "admin")
}

pub(super) fn resolve_ext_auth<'a>(
    cur: &CurrentPrincipalPolicySnapshot,
    signer_user_id: &str,
    external_authority: Option<&'a PrincipalHeadRef>,
) -> Result<Option<&'a PrincipalHeadRef>, SyncError> {
    if is_direct_admin(&cur.projection, signer_user_id) {
        return Ok(None);
    }
    external_authority.map(Some).ok_or_else(|| {
        SyncError::protocol("external principal authority is required for non-direct admin")
    })
}
