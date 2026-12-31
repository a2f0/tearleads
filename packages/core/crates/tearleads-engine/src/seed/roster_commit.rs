//! High-level group policy commit workflows for online Continuity `--roster`
//! folder grants and single-user roster admission (`seed-sync-refusals` parity).

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::org_read_model::OrgContainerGrantRow;
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use crate::admin::http::AdminHttpClient;
use crate::admin::policy_mutations_ops::{
    GroupPolicyUpdateContext, OrgDirectorySuccessorInput,
    build_organization_directory_successor_policy, build_set_group_container_grant_policy,
};
use crate::admin::policy_types::{
    PrincipalGrantEntry, PrincipalProjectionEntry, SignedPrincipalPolicyOutput,
};
use crate::sync::mutations::{
    CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, CODE_CONTAINER_MUTATION_STATE_STALE,
    ContainerMutationContext, ContainerProjectionWire, ContainerShareRecipient,
    GroupPrincipalPolicyRef, SyncLanePorts, UserEncryptionTarget, rekey_container, share_container,
};
use crate::sync::{SyncError, validate_path_segment};

use super::SeedError;
use super::resilience::{
    fetch_container_projection_warming_into, normalize_policy_commit_error,
    warm_projection_signers, with_warmed_signers,
};
use super::roster::{
    RegisteredSeedMember, RosterProvisioningContext, RosterSeedReport, admit_member_to_roster,
};
use super::roster_admins::projection_already_grants_user;
use super::roster_grants::{
    build_next_org_authority_descriptor, collect_projection_targets,
    extract_encapsulation_public_key, extract_member_envelopes, folder_grant_already_held,
    projection_already_grants_group,
};
use super::roster_rematerialize::{
    GroupPolicyRematCommit, RosterRematContext, commit_group_policy_with_rematerialization,
    merge_group_policies_with_named, snapshot_to_policy_ref,
};
use super::spec::{SeedFolderAccess, SeedFolderGrant, SeedFolderGrantSubject};

/// Commits a signed group policy together with its lockstep organization
/// directory successor via `PUT /organizations/{org}/groups/{gid}/policy-commit`.
pub(super) fn commit_group_policy_with_org_successor<S, H, K, R>(
    storage: Option<&mut S>,
    client: &mut AdminHttpClient<'_, H, K>,
    rng: &mut R,
    group_id: &str,
    next_admin_projection: Option<&[PrincipalProjectionEntry]>,
    signed_group: &SignedPrincipalPolicyOutput,
    ctx: &mut RosterProvisioningContext<'_>,
) -> Result<Value, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let admin_projection =
        next_admin_projection.unwrap_or(ctx.organization_policy.projection.as_slice());
    let org_targets = collect_projection_targets(
        admin_projection,
        &ctx.known_member_targets,
        ctx.owner_encryption_target,
    )?;
    let (next_descriptor, next_org_payload_ct) =
        build_next_org_authority_descriptor(ctx, &signed_group.head)?;
    let signed_org = build_organization_directory_successor_policy(
        rng,
        &ctx.signer,
        &OrgDirectorySuccessorInput {
            current: &ctx.organization_policy,
            next_descriptor: &next_descriptor,
            admin_projection,
            admin_targets: &org_targets,
            signer_encryption_secret_key: ctx.owner_encryption_secret_key,
            signed_at: ctx.signed_at,
        },
    )?;
    let path = format!(
        "/organizations/{}/groups/{group_id}/policy-commit",
        ctx.organization_id
    );
    let body = json!({
        "groupPolicy": signed_group.request_json,
        "organizationPolicy": signed_org.request_json,
    });
    let resp = match storage {
        Some(storage) => client.put_json_verified(storage, &path, Some(&body), true),
        None => client.put_json(&path, Some(&body), true),
    }
    .map_err(normalize_policy_commit_error)?;
    ctx.organization_policy.head = signed_org.head;
    ctx.organization_policy.payload_ciphertext = next_org_payload_ct;
    ctx.organization_policy.projection = admin_projection.to_vec();
    ctx.organization_policy.encapsulation_public_key =
        extract_encapsulation_public_key(&signed_org.request_json)?;
    ctx.organization_policy.member_envelopes = extract_member_envelopes(&signed_org.request_json)?;
    Ok(resp)
}

/// Verified container mutation context and mutable projection/KEK caches
/// shared across online roster policy commits.
pub struct RosterOnlineMutationState<'a> {
    /// Verified container mutation context.
    pub mutation_ctx: &'a ContainerMutationContext<'a>,
    /// Verified container projections indexed by container ID.
    pub container_projections: &'a mut BTreeMap<String, Value>,
    /// Known container KEKs indexed by `containerKeyEpochId`.
    pub known_keks: &'a mut StringMap<Zeroizing<[u8; 32]>>,
}

impl std::fmt::Debug for RosterOnlineMutationState<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RosterOnlineMutationState")
            .field("mutation_ctx", &self.mutation_ctx)
            .field("container_projections", &self.container_projections.len())
            .finish_non_exhaustive()
    }
}

/// Target folder and group grant parameters for
/// [`grant_folder_group_with_policy_commit_online`].
#[derive(Debug, Clone, Copy)]
pub struct FolderGroupPolicyCommitRequest<'a> {
    /// Target folder container ID.
    pub folder_id: &'a str,
    /// Custom group display name.
    pub group_name: &'a str,
    /// Desired folder access level.
    pub access: SeedFolderAccess,
    /// Existing organization container grants used for idempotency checks.
    pub existing_grants: &'a [OrgContainerGrantRow],
}

/// Idempotently admits an already-registered user onto an organization's
/// reserved Members group (rematerializing any stale container grants such as
/// Organization Metadata atomically). Returns `true` if newly added.
///
/// # Errors
/// Returns [`SeedError`] on invalid IDs, policy signing failure, or HTTP error.
pub fn admit_member_to_roster_online<S, HS, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, HS, C, K, R>,
    admin_client: &mut AdminHttpClient<'_, H, K>,
    state: &mut RosterOnlineMutationState<'_>,
    member: &RegisteredSeedMember,
    ctx: &mut RosterProvisioningContext<'_>,
) -> Result<bool, SeedError>
where
    S: StoragePort + ?Sized,
    HS: HttpPort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    validate_path_segment(ctx.organization_id, "organizationId")?;
    let mut group_policies = state.mutation_ctx.group_policies.clone();
    let mut remat = RosterRematContext::new(
        lane.storage,
        lane.client,
        lane.held_citations,
        state.mutation_ctx,
        &mut group_policies,
        state.container_projections,
        state.known_keks,
    );
    let mut report = RosterSeedReport::default();
    admit_member_to_roster(
        admin_client,
        Some(&mut remat),
        lane.crypto,
        lane.rng,
        member,
        ctx,
        &mut report,
    )?;
    Ok(report.member_group_additions > 0)
}

/// Idempotently grants one named custom group `request.access` on
/// `request.folder_id` via a signed group policy commit carrying rematerialized
/// `containerMutations`. Suitable for both owner and co-admin actors. Returns
/// `true` if a new or upgraded grant was committed.
///
/// # Errors
/// Returns [`SeedError`] if the group is missing or the policy commit fails.
pub fn grant_folder_group_with_policy_commit_online<S, H, HA, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    state: &mut RosterOnlineMutationState<'_>,
    request: &FolderGroupPolicyCommitRequest<'_>,
    folder_projection: &mut Value,
    group_policies_by_name: &mut StringMap<GroupPrincipalPolicyRef>,
    roster_ctx: &mut RosterProvisioningContext<'_>,
) -> Result<bool, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut group_policies =
        merge_group_policies_with_named(state.mutation_ctx.group_policies, group_policies_by_name);
    let mut remat = RosterRematContext::new(
        lane.storage,
        lane.client,
        lane.held_citations,
        state.mutation_ctx,
        &mut group_policies,
        state.container_projections,
        state.known_keks,
    );
    let grants = [SeedFolderGrant::group(request.group_name, request.access)];
    let mut target = FolderGroupPolicyCommitTarget {
        folder_id: request.folder_id,
        folder_projection,
        grants: &grants,
        existing_grants: request.existing_grants,
    };
    let added = grant_folder_groups_with_policy_commit(
        admin_client,
        &mut remat,
        lane.crypto,
        lane.rng,
        &mut target,
        group_policies_by_name,
        roster_ctx,
    )?;
    Ok(added > 0)
}

/// Folder target, desired group grants, and existing grants for
/// [`grant_folder_groups_with_policy_commit`].
pub(super) struct FolderGroupPolicyCommitTarget<'a> {
    pub(super) folder_id: &'a str,
    pub(super) folder_projection: &'a mut Value,
    pub(super) grants: &'a [SeedFolderGrant],
    pub(super) existing_grants: &'a [OrgContainerGrantRow],
}

/// Grants a folder to Continuity groups via signed group policy commits
/// (`PUT /organizations/{org}/groups/{gid}/policy-commit` carrying rematerialized
/// `containerMutations`), matching `shareWithGroup.ts` and the live API's
/// signed principal grant index invariant. Non-group grants in `target.grants`
/// are ignored.
pub(super) fn grant_folder_groups_with_policy_commit<S, H, HA, K, C, R>(
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    remat: &mut RosterRematContext<'_, '_, '_, S, H, K>,
    crypto: &C,
    rng: &mut R,
    target: &mut FolderGroupPolicyCommitTarget<'_>,
    group_policies_by_name: &mut tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    roster_ctx: &mut RosterProvisioningContext<'_>,
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let _ = remat.container_projections.insert(
        target.folder_id.to_owned(),
        target.folder_projection.clone(),
    );
    let mut granted = 0_usize;
    for grant in target.grants {
        let SeedFolderGrantSubject::Group(ref group_name) = grant.subject else {
            continue;
        };
        let Some(mut snapshot) = roster_ctx.existing_custom_groups.get(group_name).cloned() else {
            return Err(SeedError::InvalidSpec(format!(
                "The group {group_name} does not exist."
            )));
        };
        if folder_grant_already_held(
            target.existing_grants,
            target.folder_id,
            &snapshot.head.principal_id,
            grant.access,
        ) || projection_already_grants_group(
            target.folder_projection,
            &snapshot.head.principal_id,
            grant.access,
        ) {
            continue;
        }
        validate_path_segment(&snapshot.head.principal_id, "groupId")?;
        let prev_key_epoch = snapshot.head.key_epoch;
        let mut signed = build_set_group_container_grant_policy(
            rng,
            &roster_ctx.signer,
            &GroupPolicyUpdateContext {
                current: &snapshot,
                external_authority: Some(&roster_ctx.admin_group_head),
                signed_at: roster_ctx.signed_at,
                container_mutations: None,
            },
            target.folder_id,
            grant.access.as_str(),
        )?;
        let mut next_grants: Vec<PrincipalGrantEntry> = snapshot
            .grants
            .iter()
            .filter(|g| g.container_id != target.folder_id)
            .cloned()
            .collect();
        next_grants.push(PrincipalGrantEntry {
            container_id: target.folder_id.to_owned(),
            access_level: grant.access.as_str().to_owned(),
        });
        let mut next_snapshot = snapshot.clone();
        next_snapshot.head = signed.head.clone();
        next_snapshot.grants.clone_from(&next_grants);
        let next_policy_ref = snapshot_to_policy_ref(&next_snapshot);
        let group_id = snapshot.head.principal_id.clone();
        let _ = commit_group_policy_with_rematerialization(
            admin_client,
            Some(remat),
            crypto,
            rng,
            &GroupPolicyRematCommit {
                group_id: &group_id,
                prev_key_epoch,
                next_policy_ref: &next_policy_ref,
                grants: &next_grants,
                next_admin_projection: None,
            },
            &mut signed,
            roster_ctx,
        )?;
        snapshot.head = signed.head;
        snapshot.grants = next_grants;
        let _ = roster_ctx
            .existing_custom_groups
            .insert(group_name.clone(), snapshot);
        let merged_named = match group_policies_by_name.remove(group_name) {
            Some(prev) => next_policy_ref.merged_with(prev),
            None => next_policy_ref,
        };
        let _ = group_policies_by_name.insert(group_name.clone(), merged_named);
        if let Some(updated) = remat.container_projections.get(target.folder_id) {
            *target.folder_projection = updated.clone();
        }
        granted += 1;
    }
    Ok(granted)
}

const MAX_SHARE_STALE_CONFLICTS: usize = 3;

/// Shares `folder_id` directly with `recipient` at `access`, skipping the HTTP
/// mutation if the verified projection already grants at least `access`.
///
/// Mirrors normal mobile/web recovery when concurrent activity intervenes:
/// - On [`SyncError::ContainerKekRepairRequired`] (e.g. recipient rotated their
///   user key epoch while already holding a grant), rekeys the named stale
///   container with `recipient`'s current target, refreshes `folder_projection`,
///   and retries.
/// - On HTTP `409` `container_mutation_state_stale` or
///   `container_ancestor_rekeys_required`, refetches `folder_projection`,
///   re-checks idempotency, and retries up to [`MAX_SHARE_STALE_CONFLICTS`] times.
pub(super) fn share_container_user_with_recovery<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    folder_id: &str,
    folder_projection: &mut Value,
    recipient: &UserEncryptionTarget,
    access: SeedFolderAccess,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<bool, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut targets_with_recipient = ctx.user_targets.clone();
    let _ = targets_with_recipient.insert(recipient.user_id.clone(), recipient.clone());
    let effective_ctx = ContainerMutationContext {
        user_targets: &targets_with_recipient,
        ..*ctx
    };
    let share_recipient = ContainerShareRecipient::User {
        target: recipient,
        access_level: access.as_str(),
    };
    let mut repaired_kek_ids = StringSet::new();
    let mut warmed_signers = None;
    for attempt in 0..=MAX_SHARE_STALE_CONFLICTS {
        if projection_already_grants_user(folder_projection, &recipient.user_id, access) {
            return Ok(false);
        }
        warm_projection_signers(
            lane.storage,
            lane.client,
            folder_projection,
            &effective_ctx,
            &mut warmed_signers,
        )?;
        let iter_ctx = with_warmed_signers(&effective_ctx, warmed_signers.as_ref());
        match share_container(
            lane,
            folder_id,
            folder_projection.clone(),
            &share_recipient,
            None,
            &iter_ctx,
            known_keks,
        ) {
            Ok(_) => return Ok(true),
            Err(SyncError::ContainerKekRepairRequired {
                container_id: stale_cid,
            }) if attempt < MAX_SHARE_STALE_CONFLICTS
                && repaired_kek_ids.insert(stale_cid.clone()) =>
            {
                let stale_proj = if stale_cid == folder_id {
                    folder_projection.clone()
                } else {
                    fetch_container_projection_warming_into(
                        lane.storage,
                        lane.client,
                        lane.held_citations,
                        &stale_cid,
                        &effective_ctx,
                        &mut warmed_signers,
                    )?
                    .into_value()
                };
                let rekey_ctx = with_warmed_signers(&effective_ctx, warmed_signers.as_ref());
                let _ = rekey_container(
                    lane,
                    ContainerProjectionWire::from_wire(&stale_proj),
                    None,
                    &rekey_ctx,
                    known_keks,
                )?;
                *folder_projection = fetch_container_projection_warming_into(
                    lane.storage,
                    lane.client,
                    lane.held_citations,
                    folder_id,
                    &effective_ctx,
                    &mut warmed_signers,
                )?
                .into_value();
            }
            Err(SyncError::HttpStatus(http))
                if http.status == 409
                    && matches!(
                        http.code.as_deref(),
                        Some(
                            CODE_CONTAINER_MUTATION_STATE_STALE
                                | CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED
                        )
                    )
                    && attempt < MAX_SHARE_STALE_CONFLICTS =>
            {
                *folder_projection = fetch_container_projection_warming_into(
                    lane.storage,
                    lane.client,
                    lane.held_citations,
                    folder_id,
                    &effective_ctx,
                    &mut warmed_signers,
                )?
                .into_value();
            }
            Err(err) => return Err(SeedError::Sync(err)),
        }
    }
    unreachable!("loop always returns on the final attempt")
}
