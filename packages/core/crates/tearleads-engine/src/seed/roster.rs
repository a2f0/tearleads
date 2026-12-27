//! Continuity roster, group, and folder-grant provisioning over `admin::*`
//! and `sync::mutations::share_container`, with a pluggable [`MemberRegistrar`]
//! trait so native CLI (`auth::register`) and browser/WASM hosts can plug in
//! member registration cleanly.

use std::collections::BTreeMap;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::identity_pins::{IdentityPinProvenance, VerifiedUserIdentity};
use tearleads_client::repos::org_read_model::{
    OrgDirectoryUserRow, OrgDirectoryUserStatus, OrgGroupMemberRole, OrgGroupMemberRow,
};
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::admin::group_metadata::GroupMetadataKey;
use crate::admin::http::AdminHttpClient;
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, build_add_group_member_policy,
};
use crate::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, PrincipalHeadRef,
    PrincipalProjectionEntry, PrincipalSigner,
};
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::validate_path_segment;

use super::SeedError;
use super::deterministic::derive_member_recovery_key;
use super::documents::ContinuityGroup;
pub use super::roster_admins::{
    folder_user_grant_already_held, grant_folder_user_online,
    member_target_to_user_encryption_target, projection_already_grants_user,
};
pub use super::roster_commit::{
    admit_member_to_roster_online, grant_folder_group_with_policy_commit_online,
};
use super::roster_grants::{
    collect_projection_targets, ensure_custom_group_with_members, extract_encapsulation_public_key,
    extract_member_envelopes,
};
pub use super::roster_grants::{folder_grant_already_held, grant_folder_groups};
use super::roster_rematerialize::{
    RosterRematContext, commit_group_policy_with_rematerialization, snapshot_to_policy_ref,
};

/// Registered member identity returned by [`MemberRegistrar::register_member`].
#[derive(Clone, PartialEq, Eq)]
pub struct RegisteredSeedMember {
    /// Whether this call newly created the account (`false` when already registered).
    pub created: bool,
    /// Member user UUID.
    pub user_id: String,
    /// Member personal organization UUID.
    pub organization_id: String,
    /// Member primary device ID.
    pub device_id: String,
    /// Member ML-DSA-87 signing public key (`2,592` bytes).
    pub signing_public_key: Vec<u8>,
    /// Member root identity ML-KEM-1024 encapsulation public key (`1,568` bytes,
    /// committed in `user_identity_bundle_fingerprint`).
    pub encapsulation_public_key: Vec<u8>,
    /// Member current user-key-epoch ML-KEM-1024 public key (`1,568` bytes,
    /// used to wrap principal `memberEnvelopes`).
    pub user_encryption_public_key: Vec<u8>,
    /// Member device-chain state hash (64-char hex).
    pub user_device_state_hash: String,
    /// Member current user key epoch (`>= 1`).
    pub user_key_epoch: u64,
}

impl std::fmt::Debug for RegisteredSeedMember {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegisteredSeedMember")
            .field("created", &self.created)
            .field("user_id", &self.user_id)
            .field("organization_id", &self.organization_id)
            .field("device_id", &self.device_id)
            .field("user_key_epoch", &self.user_key_epoch)
            .finish_non_exhaustive()
    }
}

impl RegisteredSeedMember {
    /// Computes the member's identity-link v1 commitment for `identity_trust_domain`
    /// matching `tearleads_core::identity::user_identity_bundle_fingerprint`.
    #[must_use]
    pub fn identity_bundle_fingerprint(&self, identity_trust_domain: &str) -> String {
        user_identity_bundle_fingerprint(
            identity_trust_domain,
            &self.user_id,
            &self.signing_public_key,
            &self.encapsulation_public_key,
        )
    }

    fn verified_identity(&self, identity_trust_domain: &str) -> VerifiedUserIdentity {
        VerifiedUserIdentity {
            identity_trust_domain: identity_trust_domain.to_owned(),
            organization_id: None,
            user_id: self.user_id.clone(),
            signing_public_key: encode_canonical_base64(&self.signing_public_key),
            encapsulation_public_key: encode_canonical_base64(&self.encapsulation_public_key),
            device_state_hash: self.user_device_state_hash.clone(),
            provenance: IdentityPinProvenance::SelfPin,
        }
    }

    /// Converts this registered member into a [`MemberEncryptionTarget`].
    #[must_use]
    pub fn to_encryption_target(&self) -> MemberEncryptionTarget {
        MemberEncryptionTarget {
            user_id: self.user_id.clone(),
            user_device_state_hash: self.user_device_state_hash.clone(),
            user_key_epoch: self.user_key_epoch,
            public_key: self.user_encryption_public_key.clone(),
        }
    }

    /// Converts this registered member into a `"member"` [`PrincipalProjectionEntry`].
    #[must_use]
    pub fn to_member_projection(&self, identity_trust_domain: &str) -> PrincipalProjectionEntry {
        PrincipalProjectionEntry {
            user_id: self.user_id.clone(),
            role: "member".to_owned(),
            identity_bundle_fingerprint: self.identity_bundle_fingerprint(identity_trust_domain),
        }
    }

    /// Converts this registered member into an `"admin"` [`PrincipalProjectionEntry`].
    #[must_use]
    pub fn to_admin_projection(&self, identity_trust_domain: &str) -> PrincipalProjectionEntry {
        PrincipalProjectionEntry {
            user_id: self.user_id.clone(),
            role: "admin".to_owned(),
            identity_bundle_fingerprint: self.identity_bundle_fingerprint(identity_trust_domain),
        }
    }
}

/// Pluggable callback trait for registering derived member/collaborator accounts.
///
/// `tearleads-cli` plugs in `auth::register` over `HttpPort`; WASM hosts plug in
/// their worker registration flow; tests plug in deterministic fakes.
pub trait MemberRegistrar {
    /// Registers (or looks up if already registered) the account for `recovery_key`.
    ///
    /// # Errors
    /// Returns [`SeedError`] if registration or identity verification fails.
    fn register_member(&mut self, recovery_key: &str) -> Result<RegisteredSeedMember, SeedError>;
}

/// Pure admission decision matching `planRosterAdmission` in `rosterSeed.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RosterAdmissionPlan {
    /// User is already active on the roster or already a member-group member.
    Idle,
    /// User must be added to the organization's reserved Members group.
    AddToMemberGroup {
        /// Reserved Members group ID.
        member_group_id: String,
        /// Target user ID.
        user_id: String,
    },
}

/// Returns `true` when `user_id` is an active entry on `directory_users`.
#[must_use]
pub fn is_user_on_roster(directory_users: &[OrgDirectoryUserRow], user_id: &str) -> bool {
    directory_users
        .iter()
        .any(|u| u.user_id == user_id && u.status == OrgDirectoryUserStatus::Active)
}

/// Returns `true` when `user_id` is already a member of `group_id`.
#[must_use]
pub fn is_user_in_group(
    group_members: &[OrgGroupMemberRow],
    group_id: &str,
    user_id: &str,
) -> bool {
    group_members
        .iter()
        .any(|m| m.group_id == group_id && m.user_id == user_id)
}

/// Computes whether `user_id` still needs admission into `member_group_id`
/// (`planRosterAdmission`).
#[must_use]
pub fn plan_roster_admission(
    directory_users: &[OrgDirectoryUserRow],
    member_group_id: Option<&str>,
    group_members: &[OrgGroupMemberRow],
    user_id: &str,
) -> RosterAdmissionPlan {
    let Some(mgid) = member_group_id else {
        return RosterAdmissionPlan::Idle;
    };
    if is_user_on_roster(directory_users, user_id) || is_user_in_group(group_members, mgid, user_id)
    {
        return RosterAdmissionPlan::Idle;
    }
    RosterAdmissionPlan::AddToMemberGroup {
        member_group_id: mgid.to_owned(),
        user_id: user_id.to_owned(),
    }
}

/// Verified organization policy state required to author new groups and
/// group-membership policy commits during `seed --roster`.
pub struct RosterProvisioningContext<'a> {
    /// Owning organization UUID.
    pub organization_id: &'a str,
    /// Canonical deployment identity trust domain for v1 identity-link fingerprints.
    pub identity_trust_domain: &'a str,
    /// Admin signer credentials.
    pub signer: PrincipalSigner<'a>,
    /// Owner's root signing private key for deriving member recovery keys and deterministic group IDs.
    pub owner_signing_private_key: &'a [u8],
    /// Owner's ML-KEM-1024 secret key for unwrapping group policies without unnecessary rotation.
    pub owner_encryption_secret_key: Option<&'a [u8]>,
    /// Founder/admin projection entry included on newly created custom groups.
    pub owner_projection: &'a PrincipalProjectionEntry,
    /// Founder/admin encryption target included on newly created custom groups.
    pub owner_encryption_target: &'a MemberEncryptionTarget,
    /// Reserved Admins group ID.
    pub admin_group_id: &'a str,
    /// Verified reserved Admins group head (`principalType == "group"`), included
    /// in organization authority descriptors and used as `externalAuthority` when
    /// the signer acts as an org admin rather than a direct group admin.
    pub admin_group_head: PrincipalHeadRef,
    /// Current verified reserved Admins group policy snapshot.
    pub admin_group_policy: CurrentPrincipalPolicySnapshot,
    /// Reserved Members group ID.
    pub member_group_id: &'a str,
    /// Current verified organization policy snapshot (updated as custom groups are added).
    pub organization_policy: CurrentPrincipalPolicySnapshot,
    /// Current verified reserved Members group policy snapshot.
    pub member_group_policy: CurrentPrincipalPolicySnapshot,
    /// Existing custom group policy snapshots indexed by group display name.
    pub existing_custom_groups: BTreeMap<String, CurrentPrincipalPolicySnapshot>,
    /// Existing active directory users.
    pub directory_users: Vec<OrgDirectoryUserRow>,
    /// Existing group membership rows.
    pub group_members: Vec<OrgGroupMemberRow>,
    /// Existing member encryption targets indexed by `user_id` (used when updating policies).
    pub known_member_targets: BTreeMap<String, MemberEncryptionTarget>,
    /// Roster Profiles system container, which holds each member's name.
    pub roster_profile_container_id: &'a str,
    /// Optional container KEK material (`group-metadata-v1`) required to encrypt
    /// custom group display names whenever a new custom group is created.
    pub group_metadata_key: Option<GroupMetadataKey<'a>>,
    /// Canonical ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`).
    pub signed_at: &'a str,
}

impl std::fmt::Debug for RosterProvisioningContext<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RosterProvisioningContext")
            .field("organization_id", &self.organization_id)
            .field("identity_trust_domain", &self.identity_trust_domain)
            .field("signer", &self.signer)
            .field("admin_group_id", &self.admin_group_id)
            .field("member_group_id", &self.member_group_id)
            .field("existing_custom_groups", &self.existing_custom_groups.len())
            .finish_non_exhaustive()
    }
}

/// Summary returned by [`provision_roster_groups`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RosterSeedReport {
    /// Total distinct members provisioned (registered or reused).
    pub members: usize,
    /// Total groups ensured.
    pub groups: usize,
    /// Number of newly created custom groups.
    pub groups_created: usize,
    /// Number of members newly added to the reserved Members group.
    pub member_group_additions: usize,
    /// Number of members newly added to custom groups.
    pub custom_group_additions: usize,
    /// Number of members newly promoted to the reserved Admins group.
    pub admins_promoted: usize,
    /// Number of roster profile documents bound via `PUT /organizations/{id}/roster/{uid}`.
    pub roster_profiles_bound: usize,
    /// Resolved `contact_id -> RegisteredSeedMember`.
    pub registered_members: BTreeMap<String, RegisteredSeedMember>,
    /// Resolved `group_name -> GroupPrincipalPolicyRef` ready for [`grant_folder_groups`].
    pub group_policies_by_name: tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
}

/// Provisions derived member accounts, admits them onto the organization roster
/// (via the reserved Members group), and creates/populates each Continuity group
/// idempotently via `admin::policy_mutations_ops`.
///
/// # Errors
/// Returns [`SeedError`] on invalid IDs, registration failure, policy authoring
/// failure, or HTTP error.
pub fn provision_roster_groups<H, K, C, R, M>(
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    registrar: &mut M,
    groups: &[ContinuityGroup],
    ctx: &mut RosterProvisioningContext<'_>,
) -> Result<RosterSeedReport, SeedError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    M: MemberRegistrar + ?Sized,
{
    provision_roster_groups_with_remat::<dyn StoragePort, H, H, K, C, R, M>(
        client, None, crypto, rng, registrar, groups, ctx,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn provision_roster_groups_with_remat<S, HS, H, K, C, R, M>(
    client: &mut AdminHttpClient<'_, H, K>,
    mut remat_opt: Option<&mut RosterRematContext<'_, '_, '_, S, HS, K>>,
    crypto: &C,
    rng: &mut R,
    registrar: &mut M,
    groups: &[ContinuityGroup],
    ctx: &mut RosterProvisioningContext<'_>,
) -> Result<RosterSeedReport, SeedError>
where
    S: StoragePort + ?Sized,
    HS: HttpPort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    M: MemberRegistrar + ?Sized,
{
    validate_path_segment(ctx.organization_id, "organizationId")?;
    let mut report = RosterSeedReport {
        groups: groups.len(),
        ..RosterSeedReport::default()
    };

    for group in groups {
        let mut group_member_refs = Vec::with_capacity(group.members.len());
        for member in &group.members {
            let registered = if let Some(existing) =
                report.registered_members.get(&member.contact_id)
            {
                existing.clone()
            } else {
                let recovery_key =
                    derive_member_recovery_key(ctx.owner_signing_private_key, &member.contact_id)?;
                let reg = registrar.register_member(&recovery_key)?;
                admit_member_to_roster(
                    client,
                    remat_opt.as_deref_mut(),
                    crypto,
                    rng,
                    &reg,
                    ctx,
                    &mut report,
                )?;
                ctx.known_member_targets
                    .insert(reg.user_id.clone(), reg.to_encryption_target());
                report
                    .registered_members
                    .insert(member.contact_id.clone(), reg.clone());
                reg
            };
            group_member_refs.push(registered);
        }

        let policy_ref = ensure_custom_group_with_members(
            client,
            remat_opt.as_deref_mut(),
            crypto,
            rng,
            &group.name,
            &group_member_refs,
            ctx,
            &mut report,
        )?;
        report
            .group_policies_by_name
            .insert(group.name.clone(), policy_ref);
    }
    report.members = report.registered_members.len();
    Ok(report)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn admit_member_to_roster<S, HS, H, K, C, R>(
    client: &mut AdminHttpClient<'_, H, K>,
    remat_opt: Option<&mut RosterRematContext<'_, '_, '_, S, HS, K>>,
    crypto: &C,
    rng: &mut R,
    member: &RegisteredSeedMember,
    ctx: &mut RosterProvisioningContext<'_>,
    report: &mut RosterSeedReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    HS: HttpPort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let identity = member.verified_identity(ctx.identity_trust_domain);
    ctx.signer.checkpoints.remember_identity(identity);
    let plan = plan_roster_admission(
        &ctx.directory_users,
        Some(ctx.member_group_id),
        &ctx.group_members,
        &member.user_id,
    );
    if let RosterAdmissionPlan::AddToMemberGroup {
        member_group_id,
        user_id,
    } = plan
    {
        validate_path_segment(&member_group_id, "memberGroupId")?;
        let current_targets = collect_projection_targets(
            &ctx.member_group_policy.projection,
            &ctx.known_member_targets,
            ctx.owner_encryption_target,
        )?;
        let target_proj = member.to_member_projection(ctx.identity_trust_domain);
        let target_enc = member.to_encryption_target();
        let prev_key_epoch = ctx.member_group_policy.head.key_epoch;
        let mut signed = build_add_group_member_policy(
            rng,
            &ctx.signer,
            &AddGroupMemberInput {
                context: GroupPolicyUpdateContext {
                    current: &ctx.member_group_policy,
                    external_authority: Some(&ctx.admin_group_head),
                    signed_at: ctx.signed_at,
                    container_mutations: None,
                },
                target_member: &target_proj,
                target_encryption: &target_enc,
                current_member_targets: &current_targets,
                signer_encryption_secret_key: ctx.owner_encryption_secret_key,
            },
        )?;
        let next_pk = extract_encapsulation_public_key(&signed.request_json)?;
        let next_envs = extract_member_envelopes(&signed.request_json)?;
        let mut next_snap = ctx.member_group_policy.clone();
        next_snap.head = signed.head.clone();
        next_snap.encapsulation_public_key.clone_from(&next_pk);
        next_snap.projection.push(target_proj.clone());
        let next_ref = snapshot_to_policy_ref(&next_snap);
        let grants = ctx.member_group_policy.grants.clone();
        let _ = commit_group_policy_with_rematerialization(
            client,
            remat_opt,
            crypto,
            rng,
            &member_group_id,
            prev_key_epoch,
            &next_ref,
            &grants,
            None,
            &mut signed,
            ctx,
        )?;
        let next_state_hash = signed.head.state_hash.clone();
        ctx.member_group_policy.head = signed.head;
        ctx.member_group_policy.encapsulation_public_key = next_pk;
        ctx.member_group_policy.member_envelopes = next_envs;
        ctx.member_group_policy.projection.push(target_proj);
        let sort_order = i64::try_from(ctx.group_members.len()).unwrap_or(i64::MAX);
        ctx.group_members.push(OrgGroupMemberRow {
            organization_id: ctx.organization_id.to_owned(),
            group_id: member_group_id,
            user_id,
            sort_order,
            state_hash: next_state_hash,
            role: OrgGroupMemberRole::Member,
        });
        report.member_group_additions += 1;
    }
    Ok(())
}
