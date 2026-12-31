//! Continuity schema-v10 co-admin promotion, extended roster member discovery,
//! and direct individual-user folder grant provisioning.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::org_read_model::{
    OrgContainerGrantRow, OrgGroupMemberRole, OrgGroupMemberRow,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;

use crate::admin::http::AdminHttpClient;
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, build_add_group_member_policy,
};
use crate::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, PrincipalHeadRef,
    PrincipalProjectionEntry,
};
use crate::sync::hex_lower;
use crate::sync::mutations::{GroupPrincipalPolicyRef, SyncLanePorts, UserEncryptionTarget};
use crate::sync::validate_path_segment;

use super::SeedError;
use super::deterministic::derive_member_recovery_key;
use super::documents::ContinuityGroupMember;
use super::resilience::fetch_container_projection_warming;
use super::roster::{
    MemberRegistrar, RegisteredSeedMember, RosterProvisioningContext, RosterSeedReport,
    admit_member_to_roster,
};
use super::roster_commit::{RosterOnlineMutationState, share_container_user_with_recovery};
use super::roster_grants::{
    collect_projection_targets, extract_encapsulation_public_key, extract_member_envelopes,
    folder_subject_grant_already_held, projection_already_grants_subject,
};
use super::roster_rematerialize::{
    GroupPolicyRematCommit, RosterRematContext, build_remat_verify_ctx,
    commit_group_policy_with_rematerialization, merge_group_policies_for_ctx,
    pin_roster_group_owners, snapshot_to_policy_ref,
};
use super::spec::{SeedFolder, SeedFolderAccess, SeedFolderGrantSubject, SeedSpec};

/// Collects every distinct named contact that requires an account and roster
/// admission during `seed --roster`: group members, co-admins (`spec.admins`),
/// and direct `{ user }` folder grant recipients across the folder tree.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if any referenced contact lacks a first
/// or last name.
pub(crate) fn collect_roster_members(
    spec: &SeedSpec,
) -> Result<Vec<ContinuityGroupMember>, SeedError> {
    let contacts = StringMap::from_pairs(spec.contacts.iter().map(|c| (c.id.clone(), &c.fields)));
    let mut seen = StringSet::new();
    let mut out = Vec::new();
    let mut push_contact = |contact_id: &str| -> Result<(), SeedError> {
        if !seen.insert_str(contact_id) {
            return Ok(());
        }
        let fields = contacts.get(contact_id);
        let first = fields.and_then(|f| f.get("firstName")).unwrap_or("");
        let last = fields.and_then(|f| f.get("lastName")).unwrap_or("");
        if first.is_empty() || last.is_empty() {
            return Err(SeedError::InvalidSpec(format!(
                "Roster member {contact_id} has no contact name."
            )));
        }
        out.push(ContinuityGroupMember {
            contact_id: contact_id.to_owned(),
            first_name: first.to_owned(),
            last_name: last.to_owned(),
        });
        Ok(())
    };
    for group in &spec.groups {
        for cid in &group.members {
            push_contact(cid)?;
        }
    }
    for cid in &spec.admins {
        push_contact(cid)?;
    }
    collect_folder_user_grant_ids(&spec.folders, &mut push_contact)?;
    Ok(out)
}

fn collect_folder_user_grant_ids(
    folders: &[SeedFolder],
    push_contact: &mut dyn FnMut(&str) -> Result<(), SeedError>,
) -> Result<(), SeedError> {
    for folder in folders {
        for grant in &folder.grants {
            if let SeedFolderGrantSubject::User(ref cid) = grant.subject {
                push_contact(cid)?;
            }
        }
        collect_folder_user_grant_ids(&folder.folders, push_contact)?;
    }
    Ok(())
}

/// Mutable provisioning context and running seed report updated together
/// during roster admission and admin promotion.
pub(super) struct RosterSeedState<'a, 'ctx> {
    pub(super) ctx: &'a mut RosterProvisioningContext<'ctx>,
    pub(super) report: &'a mut RosterSeedReport,
}

/// Ensures `contact_id` has a registered account and is admitted onto the
/// organization roster (`Members` group), caching the registration in
/// `state.report` and `state.ctx.known_member_targets`.
pub(super) fn ensure_contact_registered_and_admitted<S, HS, H, K, C, R, M>(
    client: &mut AdminHttpClient<'_, H, K>,
    remat_opt: Option<&mut RosterRematContext<'_, '_, '_, S, HS, K>>,
    crypto: &C,
    rng: &mut R,
    registrar: &mut M,
    contact_id: &str,
    state: &mut RosterSeedState<'_, '_>,
) -> Result<RegisteredSeedMember, SeedError>
where
    S: StoragePort + ?Sized,
    HS: HttpPort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    M: MemberRegistrar + ?Sized,
{
    if let Some(existing) = state.report.registered_members.get(contact_id) {
        return Ok(existing.clone());
    }
    let recovery_key = derive_member_recovery_key(state.ctx.owner_signing_private_key, contact_id)?;
    let reg = registrar.register_member(&recovery_key)?;
    admit_member_to_roster(
        client,
        remat_opt,
        crypto,
        rng,
        &reg,
        state.ctx,
        state.report,
    )?;
    state
        .ctx
        .known_member_targets
        .insert(reg.user_id.clone(), reg.to_encryption_target());
    state
        .report
        .registered_members
        .insert(contact_id.to_owned(), reg.clone());
    Ok(reg)
}

/// Promotes each contact ID in `admin_contact_ids` into the organization's
/// reserved `Admins` group (and mirrors the updated `Admins` projection in
/// `organizationPolicy` while rematerializing `Admins`'s grants on `root` and
/// `Organization Metadata`).
pub(super) fn promote_admins_online<S, HS, H, K, C, R>(
    client: &mut AdminHttpClient<'_, H, K>,
    mut remat_opt: Option<&mut RosterRematContext<'_, '_, '_, S, HS, K>>,
    crypto: &C,
    rng: &mut R,
    admin_contact_ids: &[String],
    state: &mut RosterSeedState<'_, '_>,
    on_progress: &mut dyn FnMut(&str),
) -> Result<Vec<String>, SeedError>
where
    S: StoragePort + ?Sized,
    HS: HttpPort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut refreshed_container_ids = Vec::new();
    for admin_contact_id in admin_contact_ids {
        let Some(member) = state
            .report
            .registered_members
            .get(admin_contact_id)
            .cloned()
        else {
            return Err(SeedError::InvalidSpec(format!(
                "Admin contact {admin_contact_id} was not provisioned."
            )));
        };
        if state
            .ctx
            .admin_group_policy
            .projection
            .iter()
            .any(|entry| entry.user_id == member.user_id)
        {
            continue;
        }
        on_progress(&format!("promote organization admin: {admin_contact_id}"));
        let admin_group_id = state.ctx.admin_group_id.to_owned();
        validate_path_segment(&admin_group_id, "adminGroupId")?;
        let current_snap = state.ctx.admin_group_policy.clone();
        for g in &current_snap.grants {
            if !refreshed_container_ids.contains(&g.container_id) {
                refreshed_container_ids.push(g.container_id.clone());
            }
        }
        let target_proj = member.to_admin_projection(state.ctx.identity_trust_domain);
        let target_enc = member.to_encryption_target();
        // Direct group admins (founder is admin of Admins) must not cite externalAuthority.
        let next_snap = add_member_to_group_policy(
            client,
            remat_opt.as_deref_mut(),
            crypto,
            rng,
            &AddGroupMemberTarget {
                current: &current_snap,
                external_authority: None,
                target_proj: &target_proj,
                target_enc: &target_enc,
                mirror_in_org_policy: true,
            },
            state.ctx,
        )?;
        let next_state_hash = next_snap.head.state_hash.clone();
        state.ctx.admin_group_head = next_snap.head.clone();
        state.ctx.admin_group_policy = next_snap;
        let sort_order = i64::try_from(state.ctx.group_members.len()).unwrap_or(i64::MAX);
        state.ctx.group_members.push(OrgGroupMemberRow {
            organization_id: state.ctx.organization_id.to_owned(),
            group_id: admin_group_id,
            user_id: member.user_id,
            sort_order,
            state_hash: next_state_hash,
            role: OrgGroupMemberRole::Admin,
        });
        state.report.admins_promoted += 1;
    }
    Ok(refreshed_container_ids)
}

/// Target group snapshot and member details for [`add_member_to_group_policy`].
pub(super) struct AddGroupMemberTarget<'a> {
    pub(super) current: &'a CurrentPrincipalPolicySnapshot,
    pub(super) external_authority: Option<&'a PrincipalHeadRef>,
    pub(super) target_proj: &'a PrincipalProjectionEntry,
    pub(super) target_enc: &'a MemberEncryptionTarget,
    pub(super) mirror_in_org_policy: bool,
}

/// Signs an add-member group policy successor, rematerializes all grants held
/// by `target.current`, commits `{ groupPolicy, organizationPolicy }`, and
/// returns the updated [`CurrentPrincipalPolicySnapshot`].
pub(super) fn add_member_to_group_policy<S, HS, H, K, C, R>(
    client: &mut AdminHttpClient<'_, H, K>,
    remat_opt: Option<&mut RosterRematContext<'_, '_, '_, S, HS, K>>,
    crypto: &C,
    rng: &mut R,
    target: &AddGroupMemberTarget<'_>,
    ctx: &mut RosterProvisioningContext<'_>,
) -> Result<CurrentPrincipalPolicySnapshot, SeedError>
where
    S: StoragePort + ?Sized,
    HS: HttpPort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let current_targets = collect_projection_targets(
        &target.current.projection,
        &ctx.known_member_targets,
        ctx.owner_encryption_target,
    )?;
    let prev_key_epoch = target.current.head.key_epoch;
    let mut signed = build_add_group_member_policy(
        rng,
        &ctx.signer,
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: target.current,
                external_authority: target.external_authority,
                signed_at: ctx.signed_at,
                container_mutations: None,
            },
            target_member: target.target_proj,
            target_encryption: target.target_enc,
            current_member_targets: &current_targets,
            signer_encryption_secret_key: ctx.owner_encryption_secret_key,
        },
    )?;
    let mut next_snap = target.current.clone();
    next_snap.head = signed.head.clone();
    next_snap.encapsulation_public_key = extract_encapsulation_public_key(&signed.request_json)?;
    next_snap.member_envelopes = extract_member_envelopes(&signed.request_json)?;
    next_snap.projection.push(target.target_proj.clone());
    let next_ref = snapshot_to_policy_ref(&next_snap);
    let org_proj = target
        .mirror_in_org_policy
        .then_some(next_snap.projection.as_slice());
    let _ = commit_group_policy_with_rematerialization(
        client,
        remat_opt,
        crypto,
        rng,
        &GroupPolicyRematCommit {
            group_id: &target.current.head.principal_id,
            prev_key_epoch,
            next_policy_ref: &next_ref,
            grants: &target.current.grants,
            next_admin_projection: org_proj,
        },
        &mut signed,
        ctx,
    )?;
    Ok(next_snap)
}

/// Converts a [`MemberEncryptionTarget`] into a [`UserEncryptionTarget`] for
/// `share_container` and container rekey plans.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if `user_key_epoch` is `0` or exceeds `u32::MAX`.
pub fn member_target_to_user_encryption_target(
    target: &MemberEncryptionTarget,
) -> Result<UserEncryptionTarget, SeedError> {
    let user_key_epoch = u32::try_from(target.user_key_epoch)
        .ok()
        .filter(|&epoch| epoch > 0)
        .ok_or_else(|| {
            SeedError::InvalidSpec(format!(
                "invalid user_key_epoch {} for user {}",
                target.user_key_epoch, target.user_id
            ))
        })?;
    Ok(UserEncryptionTarget {
        user_id: target.user_id.clone(),
        user_device_state_hash: target.user_device_state_hash.clone(),
        user_key_epoch,
        public_key: target.public_key.clone(),
        key_fingerprint: hex_lower(&sha256_bytes(&target.public_key)),
    })
}

/// Merges `known_member_targets` into `base` as [`UserEncryptionTarget`] entries.
pub(super) fn merge_user_targets(
    base: &StringMap<UserEncryptionTarget>,
    known_member_targets: &StringMap<MemberEncryptionTarget>,
) -> Result<StringMap<UserEncryptionTarget>, SeedError> {
    let mut merged = base.clone();
    for (uid, target) in known_member_targets {
        let user_target = member_target_to_user_encryption_target(target)?;
        let _ = merged.insert(uid.clone(), user_target);
    }
    Ok(merged)
}

/// Checks whether `existing_grants` already satisfies `(folder_id, user_id, access)`.
#[must_use]
pub fn folder_user_grant_already_held(
    existing_grants: &[OrgContainerGrantRow],
    folder_id: &str,
    user_id: &str,
    access: SeedFolderAccess,
) -> bool {
    folder_subject_grant_already_held(existing_grants, folder_id, "user", user_id, access)
}

/// Checks whether `folder_projection`'s leaf `directGrants` already grants `user_id`
/// at least `access`.
#[must_use]
pub fn projection_already_grants_user(
    folder_projection: &Value,
    user_id: &str,
    access: SeedFolderAccess,
) -> bool {
    projection_already_grants_subject(folder_projection, "user", user_id, access)
}

/// Target folder, direct recipient, and grant parameters for
/// [`grant_folder_user_online`].
#[derive(Debug, Clone, Copy)]
pub struct FolderUserGrantRequest<'a> {
    /// Target folder container ID.
    pub folder_id: &'a str,
    /// Direct recipient encryption target.
    pub recipient: &'a UserEncryptionTarget,
    /// Desired folder access level.
    pub access: SeedFolderAccess,
    /// Existing organization container grants used for idempotency checks.
    pub existing_grants: &'a [OrgContainerGrantRow],
}

/// Idempotently grants an individual roster user `request.access` on
/// `request.folder_id` via `share_container`, refreshing `folder_projection`
/// and `state.container_projections` after the mutation. Returns `true` if a
/// new or upgraded grant was committed.
///
/// # Errors
/// Returns [`SeedError`] if the user target is invalid or `share_container` fails.
pub fn grant_folder_user_online<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    state: &mut RosterOnlineMutationState<'_>,
    request: &FolderUserGrantRequest<'_>,
    folder_projection: &mut Value,
    roster_ctx: &RosterProvisioningContext<'_>,
) -> Result<bool, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    if folder_user_grant_already_held(
        request.existing_grants,
        request.folder_id,
        &request.recipient.user_id,
        request.access,
    ) || projection_already_grants_user(
        folder_projection,
        &request.recipient.user_id,
        request.access,
    ) {
        return Ok(false);
    }
    pin_roster_group_owners(lane.storage, roster_ctx)?;
    let merged_policies: StringMap<GroupPrincipalPolicyRef> =
        merge_group_policies_for_ctx(state.mutation_ctx.group_policies, roster_ctx);
    let mut merged_user_targets = merge_user_targets(
        state.mutation_ctx.user_targets,
        &roster_ctx.known_member_targets,
    )?;
    let _ =
        merged_user_targets.insert(request.recipient.user_id.clone(), request.recipient.clone());
    let effective_ctx =
        build_remat_verify_ctx(state.mutation_ctx, &merged_user_targets, &merged_policies);
    let granted = share_container_user_with_recovery(
        lane,
        request.folder_id,
        folder_projection,
        request.recipient,
        request.access,
        &effective_ctx,
        state.known_keks,
    )?;
    if granted {
        let refreshed = fetch_container_projection_warming(
            lane.storage,
            lane.client,
            lane.held_citations,
            request.folder_id,
            &effective_ctx,
        )?
        .into_value();
        *folder_projection = refreshed;
    }
    let _ = state
        .container_projections
        .insert(request.folder_id.to_owned(), folder_projection.clone());
    Ok(granted)
}
