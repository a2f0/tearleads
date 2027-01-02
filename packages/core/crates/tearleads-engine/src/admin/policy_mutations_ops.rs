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
    build_organization_directory_successor_policy, build_revoke_group_container_grant_policy,
    build_set_group_container_grant_policy,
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

tearleads_core::debug_fields! { |it| AddGroupMemberInput<'_> {
    context, target_member, has_signer_secret = it.signer_encryption_secret_key.is_some()
} }

/// Inputs for [`build_remove_group_member_policy`].
#[derive(Debug, Clone)]
pub struct RemoveGroupMemberInput<'a> {
    /// The organization's Admins group, which has to keep an admin.
    pub admin_group_id: &'a str,
    /// Existing group context.
    pub context: GroupPolicyUpdateContext<'a>,
    /// User ID being removed from the group.
    pub removed_user_id: &'a str,
    /// Remaining members' encryption targets (for mandatory ML-KEM key rotation).
    pub remaining_member_targets: &'a [MemberEncryptionTarget],
}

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

tearleads_core::debug_fields! { |it| OrgDirectorySuccessorInput<'_> {
    organization_id = it.next_descriptor.organization_id,
    group_heads_len = it.next_descriptor.group_heads.len(), admin_count = it.admin_projection.len()
} }

/// Builds and signs a version-1 initial group policy with a fresh ML-KEM-1024 keypair.
///
/// # Errors
/// Returns [`SyncError`] on invalid inputs, RNG error, or signing failure.
pub fn build_initial_group_policy<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    input: &InitialGroupPolicyInput<'_>,
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    sign_policy_with_new_key(
        rng,
        signer,
        &SignPrincipalPolicyInput {
            external_authority: input.external_authority,
            grants: input.initial_grants,
            ..SignPrincipalPolicyInput::first(
                "group",
                input.group_id,
                input.payload_ciphertext,
                input.initial_projection,
                input.signed_at,
            )
        },
        input.initial_member_targets,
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
    let descriptor = OrganizationAuthorityDescriptor {
        organization_id: input.organization_id.to_owned(),
        admin_group_id: input.admin_group_id.to_owned(),
        member_group_id: input.member_group_id.to_owned(),
        group_heads: input.group_heads.to_vec(),
    };
    sign_policy_with_new_key(
        rng,
        signer,
        &SignPrincipalPolicyInput::first(
            "organization",
            input.organization_id,
            &encode_organization_authority_descriptor(&descriptor)?,
            std::slice::from_ref(input.founder_projection),
            input.signed_at,
        ),
        std::slice::from_ref(input.founder_target),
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
        && let Some(envelopes) = wrap_current_key_for_added(
            rng,
            signer,
            cur,
            input.signer_encryption_secret_key,
            &next_projection,
            std::slice::from_ref(input.target_encryption),
        )?
    {
        return sign_principal_policy_request(
            rng,
            signer,
            &SignPrincipalPolicyInput {
                projection: &next_projection,
                member_envelopes: &envelopes,
                container_mutations: input.context.container_mutations,
                ..SignPrincipalPolicyInput::after("group", cur, input.context.signed_at)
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
    let cur = context.current;
    sign_policy_with_new_key(
        rng,
        signer,
        &SignPrincipalPolicyInput {
            external_authority: resolve_ext_auth(cur, signer.user_id, context.external_authority)?,
            projection: next_projection,
            grants: next_grants,
            container_mutations: context.container_mutations,
            ..SignPrincipalPolicyInput::after("group", cur, context.signed_at)
        },
        member_targets,
    )
}

/// A new ML-KEM-1024 key pair of a principal.
pub(crate) struct PrincipalKey {
    /// Canonical base64 public key.
    pub(crate) public_key: String,
    /// SHA-256 hex fingerprint of the public key.
    pub(crate) fingerprint: String,
    pub(crate) secret_key: Zeroizing<Vec<u8>>,
}

impl PrincipalKey {
    pub(crate) fn generate<R: RngPort + ?Sized>(rng: &mut R) -> Result<Self, SyncError> {
        let mut seed = Zeroizing::new([0_u8; 64]);
        rng.fill_bytes(&mut *seed)?;
        let (public_key, secret_key) = ml_kem1024_keygen(&*seed)?;
        Ok(Self {
            public_key: encode_canonical_base64(&public_key),
            fingerprint: hex_lower(&sha256_bytes(&public_key)),
            secret_key: Zeroizing::new(secret_key),
        })
    }
}

/// Signs `policy` with a new key, which is wrapped for `targets` and has the epoch after
/// the one in `policy`.
pub(crate) fn sign_policy_with_new_key<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    policy: &SignPrincipalPolicyInput<'_>,
    targets: &[MemberEncryptionTarget],
) -> Result<SignedPrincipalPolicyOutput, SyncError> {
    assert_targets_match_projection(policy.projection, targets)?;
    let key = PrincipalKey::generate(rng)?;
    let envelopes = wrap_principal_secret_for_members(
        rng,
        &key.secret_key,
        policy.projection,
        targets,
        &signer.checkpoints,
    )?;
    sign_principal_policy_request(
        rng,
        signer,
        &SignPrincipalPolicyInput {
            key_epoch: policy.key_epoch + 1,
            encapsulation_public_key: &key.public_key,
            key_fingerprint: &key.fingerprint,
            member_envelopes: &envelopes,
            ..policy.clone()
        },
        Some(key.secret_key),
    )
}

/// The envelopes of `current` with one for each of `added`, who are in the next
/// projection `members`. `None` if the signer cannot open the key, so that it has to be
/// rotated.
pub(super) fn wrap_current_key_for_added<R: RngPort + ?Sized>(
    rng: &mut R,
    signer: &PrincipalSigner<'_>,
    current: &CurrentPrincipalPolicySnapshot,
    signer_secret_key: Option<&[u8]>,
    members: &[PrincipalProjectionEntry],
    added: &[MemberEncryptionTarget],
) -> Result<Option<Vec<PrincipalMemberEnvelope>>, SyncError> {
    let Some(secret) = signer_secret_key.and_then(|secret_key| {
        let public_key = &current.encapsulation_public_key;
        unwrap_principal_secret_with_key(&current.member_envelopes, secret_key, public_key).ok()
    }) else {
        return Ok(None);
    };
    let mut envelopes: Vec<PrincipalMemberEnvelope> = current
        .member_envelopes
        .iter()
        .filter(|e| added.iter().all(|t| t.user_id != e.user_id))
        .cloned()
        .collect();
    envelopes.append(&mut wrap_principal_secret_for_members(
        rng,
        &secret,
        members,
        added,
        &signer.checkpoints,
    )?);
    Ok(Some(envelopes))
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
