//! Shared-organization automatic stale group key-epoch rotation
//! (Rust port of `sharedGroupEpochRotation.ts`), reusing the verified trust,
//! group-policy rekey, and container-KEK rematerialization pipeline from
//! [`super::personal_org_rotation`].

use std::collections::BTreeSet;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::compare_canonical_strings;

use crate::sync::SyncError;
use crate::sync::device_chain::{SyncUserDeviceChainParams, sync_user_device_chain};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::http::AdminHttpClient;
use super::personal_org_rotation::{PersonalOrgRotationActor, PersonalOrgRotationEffects};
use super::personal_org_rotation_rekey::rotate_one_personal_group;
use super::personal_org_rotation_remat::recover_pending_rotation_journal;
use super::personal_org_rotation_trust::{
    ResolvedRotationTrust, build_ext_auth_json, ensure_member_targets_resolved,
    find_group_head_hash, load_group_summary, load_org_and_descriptor,
};
use super::policy_mutations::PrincipalMemberEnvelope;
use super::policy_snapshot::parse_snapshot_from_summary;

/// Result of [`rotate_stale_shared_org_groups`].
#[derive(Debug)]
pub struct SharedOrgRotationOutcome {
    /// Group IDs rotated during this pass (ordered `Admins`, `Members`, custom).
    pub rotated_group_ids: Vec<String>,
    /// Cache/executor warming side effects.
    pub effects: PersonalOrgRotationEffects,
}

fn group_has_stale_member(
    envelopes: &[PrincipalMemberEnvelope],
    trust: &ResolvedRotationTrust,
) -> bool {
    envelopes.iter().any(|env| {
        trust
            .member_targets
            .get(&env.user_id)
            .is_some_and(|target| env.user_key_epoch < target.user_key_epoch)
    })
}

fn order_stale_group_ids(
    stale_ids: &[String],
    admin_group_id: &str,
    member_group_id: &str,
) -> Vec<String> {
    let mut ordered = Vec::with_capacity(stale_ids.len());
    if stale_ids.iter().any(|id| id == admin_group_id) {
        ordered.push(admin_group_id.to_owned());
    }
    if member_group_id != admin_group_id && stale_ids.iter().any(|id| id == member_group_id) {
        ordered.push(member_group_id.to_owned());
    }
    let mut custom: Vec<String> = stale_ids
        .iter()
        .filter(|id| id.as_str() != admin_group_id && id.as_str() != member_group_id)
        .cloned()
        .collect();
    tearleads_core::canonical::sort_stable_by(&mut custom, |a, b| compare_canonical_strings(a, b));
    custom.dedup();
    ordered.extend(custom);
    ordered
}

/// Inspects all active groups in `organization_id` as an online admin and
/// automatically rotates any group whose member envelopes lag behind a member's
/// verified device-chain `userKeyEpoch` (including container KEK rematerialization).
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, verification refusal, or storage error.
#[allow(clippy::too_many_arguments)]
fn collect_stale_shared_org_groups<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &mut ResolvedRotationTrust,
    organization_id: &str,
    cur_desc: &super::policy_types::OrganizationAuthorityDescriptor,
    cur_admins: &super::policy_history::VerifiedPrincipalHistorySummary,
    admins_snap: super::policy_mutations::CurrentPrincipalPolicySnapshot,
    now_iso: &str,
    now_epoch_ms: i64,
) -> Vec<String>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let admins_ext = build_ext_auth_json(cur_admins);
    let mut group_envelopes: Vec<(String, Vec<PrincipalMemberEnvelope>)> = Vec::new();
    let mut member_ids = BTreeSet::new();
    for env in &admins_snap.member_envelopes {
        let _ = member_ids.insert(env.user_id.clone());
    }
    group_envelopes.push((
        cur_desc.admin_group_id.clone(),
        admins_snap.member_envelopes,
    ));
    for head in &cur_desc.group_heads {
        if head.principal_id == cur_desc.admin_group_id {
            continue;
        }
        let Ok(summary) = load_group_summary(
            storage,
            client,
            trust,
            organization_id,
            &head.principal_id,
            Some(&head.state_hash),
            Some(&admins_ext),
            now_iso,
            now_epoch_ms,
        ) else {
            continue;
        };
        let Ok(snap) = parse_snapshot_from_summary(&summary) else {
            continue;
        };
        for env in &snap.member_envelopes {
            let _ = member_ids.insert(env.user_id.clone());
        }
        group_envelopes.push((head.principal_id.clone(), snap.member_envelopes));
    }
    for uid in member_ids {
        let _ = ensure_member_targets_resolved(storage, client, trust, &[uid], now_iso);
    }
    let stale_raw: Vec<String> = group_envelopes
        .into_iter()
        .filter(|(_, envelopes)| group_has_stale_member(envelopes, trust))
        .map(|(gid, _)| gid)
        .collect();
    order_stale_group_ids(
        &stale_raw,
        &cur_desc.admin_group_id,
        &cur_desc.member_group_id,
    )
}

#[allow(clippy::too_many_arguments)]
fn rotate_ordered_stale_groups<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    actor: &PersonalOrgRotationActor<'_>,
    trust: &mut ResolvedRotationTrust,
    organization_id: &str,
    mut cur_org: super::policy_history::VerifiedPrincipalHistorySummary,
    mut cur_desc: super::policy_types::OrganizationAuthorityDescriptor,
    mut cur_admins: super::policy_history::VerifiedPrincipalHistorySummary,
    stale_ordered: &[String],
    now_iso: &str,
    now_epoch_ms: i64,
    effects: &mut PersonalOrgRotationEffects,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let mut rotated_group_ids = Vec::with_capacity(stale_ordered.len());
    for (idx, group_id) in stale_ordered.iter().enumerate() {
        if idx > 0 {
            (cur_org, cur_desc) = load_org_and_descriptor(
                storage,
                client,
                trust,
                organization_id,
                now_iso,
                now_epoch_ms,
            )?;
            cur_admins = load_group_summary(
                storage,
                client,
                trust,
                organization_id,
                &cur_desc.admin_group_id,
                find_group_head_hash(&cur_desc, &cur_desc.admin_group_id),
                None,
                now_iso,
                now_epoch_ms,
            )?;
        }
        let is_admins = group_id == &cur_desc.admin_group_id;
        let target_summary = if is_admins {
            cur_admins.clone()
        } else {
            let latest_admins_ext = build_ext_auth_json(&cur_admins);
            load_group_summary(
                storage,
                client,
                trust,
                organization_id,
                group_id,
                find_group_head_hash(&cur_desc, group_id),
                Some(&latest_admins_ext),
                now_iso,
                now_epoch_ms,
            )?
        };
        let ext_head = (!is_admins).then(|| cur_admins.head.clone());
        rotate_one_personal_group(
            storage,
            client,
            crypto,
            rng,
            held,
            actor,
            trust,
            organization_id,
            &cur_org,
            &cur_desc,
            &cur_admins,
            &target_summary,
            ext_head.as_ref(),
            now_iso,
            now_epoch_ms,
            effects,
        )?;
        rotated_group_ids.push(group_id.clone());
    }
    Ok(rotated_group_ids)
}

/// Rotates every group in `organization_id` that carries a stale member key epoch
/// (ordered `Admins`, `Members`, then custom groups) when the caller is in `Admins`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP/storage failure, policy verification failure, or
/// KEK/policy rotation failure.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub fn rotate_stale_shared_org_groups<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    actor: &PersonalOrgRotationActor<'_>,
    organization_id: &str,
    now_ms: u64,
    now_iso: &str,
) -> Result<SharedOrgRotationOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let now_epoch_ms = i64::try_from(now_ms).unwrap_or(i64::MAX);
    let mut effects = PersonalOrgRotationEffects::default();
    let _ =
        recover_pending_rotation_journal(storage, client, actor, organization_id, &mut effects)?;
    let mut trust = ResolvedRotationTrust::new();
    let self_chain = sync_user_device_chain(
        storage,
        client.as_sync_client_mut(),
        SyncUserDeviceChainParams {
            user_id: actor.user_id,
            root_signing_public_key: actor.root_signing_public_key,
            root_recovery_public_key: actor.root_recovery_public_key,
            starting_chain: None,
            now_iso,
        },
    )?;
    trust.register_verified_user_chain(
        actor.user_id,
        actor.root_signing_public_key,
        &self_chain,
    )?;

    let (cur_org, cur_desc) = load_org_and_descriptor(
        storage,
        client,
        &trust,
        organization_id,
        now_iso,
        now_epoch_ms,
    )?;
    let cur_admins = load_group_summary(
        storage,
        client,
        &trust,
        organization_id,
        &cur_desc.admin_group_id,
        find_group_head_hash(&cur_desc, &cur_desc.admin_group_id),
        None,
        now_iso,
        now_epoch_ms,
    )?;
    let admins_snap = parse_snapshot_from_summary(&cur_admins)?;
    if !admins_snap
        .projection
        .iter()
        .any(|m| m.user_id == actor.user_id)
    {
        return Ok(SharedOrgRotationOutcome {
            rotated_group_ids: Vec::new(),
            effects,
        });
    }

    let stale_ordered = collect_stale_shared_org_groups(
        storage,
        client,
        &mut trust,
        organization_id,
        &cur_desc,
        &cur_admins,
        admins_snap,
        now_iso,
        now_epoch_ms,
    );
    if stale_ordered.is_empty() {
        return Ok(SharedOrgRotationOutcome {
            rotated_group_ids: Vec::new(),
            effects,
        });
    }

    let rotated_group_ids = rotate_ordered_stale_groups(
        storage,
        client,
        crypto,
        rng,
        held,
        actor,
        &mut trust,
        organization_id,
        cur_org,
        cur_desc,
        cur_admins,
        &stale_ordered,
        now_iso,
        now_epoch_ms,
        &mut effects,
    )?;

    Ok(SharedOrgRotationOutcome {
        rotated_group_ids,
        effects,
    })
}
