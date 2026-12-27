//! Continuity schema-v10 co-admin promotion, extended roster member discovery,
//! and direct individual-user folder grant provisioning.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::org_read_model::{
    OrgContainerGrantRow, OrgGroupMemberRole, OrgGroupMemberRow,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::admin::http::AdminHttpClient;
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, build_add_group_member_policy,
};
use crate::admin::policy_types::MemberEncryptionTarget;
use crate::sync::hex_lower;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationContext, ContainerShareRecipient, GroupPrincipalPolicyRef,
    UserEncryptionTarget, fetch_single_container_projection, share_container,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::validate_path_segment;

use super::SeedError;
use super::deterministic::derive_member_recovery_key;
use super::documents::ContinuityGroupMember;
use super::roster::{
    MemberRegistrar, RosterProvisioningContext, RosterSeedReport, admit_member_to_roster,
};
use super::roster_grants::{
    collect_projection_targets, extract_encapsulation_public_key, extract_member_envelopes,
    folder_subject_grant_already_held, projection_already_grants_subject,
};
use super::roster_rematerialize::{
    RosterRematContext, commit_group_policy_with_rematerialization, merge_group_policies_for_ctx,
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

/// Ensures every member in `members` is registered and admitted onto the
/// organization roster (`Members` group), populating `report.registered_members`
/// and `ctx.known_member_targets`.
#[allow(clippy::too_many_arguments)]
pub(super) fn ensure_roster_members_admitted<S, HS, H, K, C, R, M>(
    client: &mut AdminHttpClient<'_, H, K>,
    mut remat_opt: Option<&mut RosterRematContext<'_, '_, '_, S, HS, K>>,
    crypto: &C,
    rng: &mut R,
    registrar: &mut M,
    members: &[ContinuityGroupMember],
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
    M: MemberRegistrar + ?Sized,
{
    for member in members {
        if report.registered_members.contains_key(&member.contact_id) {
            continue;
        }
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
            report,
        )?;
        ctx.known_member_targets
            .insert(reg.user_id.clone(), reg.to_encryption_target());
        report
            .registered_members
            .insert(member.contact_id.clone(), reg);
    }
    report.members = report.registered_members.len();
    Ok(())
}

/// Promotes each contact ID in `admin_contact_ids` into the organization's
/// reserved `Admins` group (and mirrors the updated `Admins` projection in
/// `organizationPolicy` while rematerializing `Admins`'s grants on `root` and
/// `Organization Metadata`).
#[allow(clippy::too_many_arguments)]
pub(super) fn promote_admins_online<S, HS, H, K, C, R>(
    client: &mut AdminHttpClient<'_, H, K>,
    mut remat_opt: Option<&mut RosterRematContext<'_, '_, '_, S, HS, K>>,
    crypto: &C,
    rng: &mut R,
    admin_contact_ids: &[String],
    ctx: &mut RosterProvisioningContext<'_>,
    report: &mut RosterSeedReport,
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
        let Some(member) = report.registered_members.get(admin_contact_id).cloned() else {
            return Err(SeedError::InvalidSpec(format!(
                "Admin contact {admin_contact_id} was not provisioned."
            )));
        };
        if ctx
            .admin_group_policy
            .projection
            .iter()
            .any(|entry| entry.user_id == member.user_id)
        {
            continue;
        }
        on_progress(&format!("promote organization admin: {admin_contact_id}"));
        let admin_group_id = ctx.admin_group_id.to_owned();
        validate_path_segment(&admin_group_id, "adminGroupId")?;
        let current_targets = collect_projection_targets(
            &ctx.admin_group_policy.projection,
            &ctx.known_member_targets,
            ctx.owner_encryption_target,
        )?;
        let target_proj = member.to_admin_projection(ctx.identity_trust_domain);
        let target_enc = member.to_encryption_target();
        let prev_key_epoch = ctx.admin_group_policy.head.key_epoch;
        let mut signed = build_add_group_member_policy(
            rng,
            &ctx.signer,
            &AddGroupMemberInput {
                context: GroupPolicyUpdateContext {
                    current: &ctx.admin_group_policy,
                    // Direct group admins (founder is admin of Admins) must not cite externalAuthority.
                    external_authority: None,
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
        let mut next_snap = ctx.admin_group_policy.clone();
        next_snap.head = signed.head.clone();
        next_snap.encapsulation_public_key.clone_from(&next_pk);
        next_snap.member_envelopes.clone_from(&next_envs);
        next_snap.projection.push(target_proj.clone());
        let next_ref = snapshot_to_policy_ref(&next_snap);
        let grants = ctx.admin_group_policy.grants.clone();
        for g in &grants {
            if !refreshed_container_ids.contains(&g.container_id) {
                refreshed_container_ids.push(g.container_id.clone());
            }
        }
        let _ = commit_group_policy_with_rematerialization(
            client,
            remat_opt.as_deref_mut(),
            crypto,
            rng,
            &admin_group_id,
            prev_key_epoch,
            &next_ref,
            &grants,
            Some(&next_snap.projection),
            &mut signed,
            ctx,
        )?;
        let next_state_hash = signed.head.state_hash.clone();
        ctx.admin_group_head = signed.head.clone();
        ctx.admin_group_policy = next_snap;
        let sort_order = i64::try_from(ctx.group_members.len()).unwrap_or(i64::MAX);
        ctx.group_members.push(OrgGroupMemberRow {
            organization_id: ctx.organization_id.to_owned(),
            group_id: admin_group_id,
            user_id: member.user_id,
            sort_order,
            state_hash: next_state_hash,
            role: OrgGroupMemberRole::Admin,
        });
        report.admins_promoted += 1;
    }
    Ok(refreshed_container_ids)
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
    known_member_targets: &BTreeMap<String, MemberEncryptionTarget>,
) -> StringMap<UserEncryptionTarget> {
    let mut merged = base.clone();
    for (uid, target) in known_member_targets {
        if let Ok(user_target) = member_target_to_user_encryption_target(target) {
            let _ = merged.insert(uid.clone(), user_target);
        }
    }
    merged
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

/// Idempotently grants an individual roster user `access` on `folder_id` via
/// [`share_container`], refreshing `folder_projection` and `container_projections`
/// after the mutation. Returns `true` if a new or upgraded grant was committed.
///
/// # Errors
/// Returns [`SeedError`] if the user target is invalid or `share_container` fails.
#[allow(clippy::too_many_arguments)]
pub fn grant_folder_user_online<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    folder_id: &str,
    folder_projection: &mut Value,
    recipient: &UserEncryptionTarget,
    access: SeedFolderAccess,
    existing_grants: &[OrgContainerGrantRow],
    mutation_ctx: &ContainerMutationContext<'_>,
    roster_ctx: &RosterProvisioningContext<'_>,
    container_projections: &mut BTreeMap<String, Value>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<bool, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    if folder_user_grant_already_held(existing_grants, folder_id, &recipient.user_id, access)
        || projection_already_grants_user(folder_projection, &recipient.user_id, access)
    {
        return Ok(false);
    }
    pin_roster_group_owners(storage, roster_ctx)?;
    let merged_policies: StringMap<GroupPrincipalPolicyRef> =
        merge_group_policies_for_ctx(mutation_ctx.group_policies, roster_ctx);
    let mut merged_user_targets =
        merge_user_targets(mutation_ctx.user_targets, &roster_ctx.known_member_targets);
    let _ = merged_user_targets.insert(recipient.user_id.clone(), recipient.clone());
    let effective_ctx = ContainerMutationContext {
        author: mutation_ctx.author,
        caller_keys: mutation_ctx.caller_keys,
        user_targets: &merged_user_targets,
        user_chain_histories: mutation_ctx.user_chain_histories,
        group_policies: &merged_policies,
        unread_groups: None,
        signer_public_keys: mutation_ctx.signer_public_keys,
        now_iso: mutation_ctx.now_iso,
    };
    let share_recipient = ContainerShareRecipient::User {
        target: recipient,
        access_level: access.as_str(),
    };
    let _ = share_container(
        storage,
        sync_client,
        crypto,
        rng,
        held,
        folder_id,
        folder_projection.clone(),
        &share_recipient,
        None,
        &effective_ctx,
        known_keks,
    )?;
    let refreshed =
        fetch_single_container_projection(storage, sync_client, held, folder_id, &effective_ctx)?;
    *folder_projection = refreshed.clone();
    let _ = container_projections.insert(folder_id.to_owned(), refreshed);
    Ok(true)
}
