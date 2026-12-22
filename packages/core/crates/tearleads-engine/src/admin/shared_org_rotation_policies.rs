//! The signed policies that [`super::shared_org_rotation`] reads.

use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};

use super::http::AdminHttpClient;
use super::member_key_look::{UnfinishedKeyLook, WrappedMember};
use super::personal_org_rotation_trust::{
    ResolvedRotationTrust, build_ext_auth_json, find_group_head_hash, load_group_summary,
    load_org_and_descriptor,
};
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_snapshot::parse_snapshot_from_summary;
use super::policy_types::OrganizationAuthorityDescriptor;
use super::shared_org_rotation::RotationRun;
use super::shared_org_rotation_members::Progress;
use super::shared_org_rotation_refusals::{is_temporary, refuse_group};
use crate::sync::SyncError;

pub(super) struct LoadedOrganization {
    pub(super) summary: VerifiedPrincipalHistorySummary,
    pub(super) descriptor: OrganizationAuthorityDescriptor,
    pub(super) admins: VerifiedPrincipalHistorySummary,
    /// The `Admins` history as the states of the other groups cite it.
    pub(super) admins_authority: Value,
}

pub(super) struct LoadOrganizationError {
    pub(super) admin_group_id: Option<String>,
    pub(super) error: SyncError,
}

pub(super) fn load_organization<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &ResolvedRotationTrust,
    organization_id: &str,
    now_iso: &str,
    now_epoch_ms: i64,
) -> Result<LoadedOrganization, Box<LoadOrganizationError>>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let (summary, descriptor) = load_org_and_descriptor(
        storage,
        client,
        trust,
        organization_id,
        now_iso,
        now_epoch_ms,
    )
    .map_err(|error| {
        Box::new(LoadOrganizationError {
            admin_group_id: None,
            error,
        })
    })?;
    let admins = load_group_summary(
        storage,
        client,
        trust,
        organization_id,
        &descriptor.admin_group_id,
        find_group_head_hash(&descriptor, &descriptor.admin_group_id),
        None,
        now_iso,
        now_epoch_ms,
    )
    .map_err(|error| {
        Box::new(LoadOrganizationError {
            admin_group_id: Some(descriptor.admin_group_id.clone()),
            error,
        })
    })?;
    let admins_authority = build_ext_auth_json(&admins);
    Ok(LoadedOrganization {
        summary,
        descriptor,
        admins,
        admins_authority,
    })
}

pub(super) fn load_group<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &ResolvedRotationTrust,
    run: &RotationRun<'_>,
    organization: &LoadedOrganization,
    group_id: &str,
) -> Result<VerifiedPrincipalHistorySummary, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if group_id == organization.descriptor.admin_group_id {
        return Ok(organization.admins.clone());
    }
    load_group_summary(
        storage,
        client,
        trust,
        run.organization_id,
        group_id,
        find_group_head_hash(&organization.descriptor, group_id),
        Some(&organization.admins_authority),
        run.now_iso,
        run.now_epoch_ms,
    )
}

/// Reads the members of every group. A read that failed ends the look with an
/// error, because nobody knows then whether the group's key is outdated. A group
/// whose policy was refused is left out, and the others go on.
pub(super) fn read_groups<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &mut ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    organization: &LoadedOrganization,
) -> Result<Progress, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    for head in &organization.descriptor.group_heads {
        if look.groups.contains_key(&head.state_hash) {
            continue;
        }
        if look.unreadable_groups.contains(&head.state_hash) {
            let _ = trust.unreadable_groups.insert(head.principal_id.clone());
            continue;
        }
        if client.as_sync_client().requests_sent() >= run.stop_at {
            return Ok(Progress::OutOfRequests);
        }
        let group_id = head.principal_id.as_str();
        let snapshot = load_group(storage, client, trust, run, organization, group_id)
            .and_then(|summary| parse_snapshot_from_summary(&summary));
        let snapshot = match snapshot {
            Ok(snapshot) => snapshot,
            Err(err) if is_temporary(&err) => return Err(err),
            Err(err) => {
                let api_origin = client.as_sync_client().api_origin().to_owned();
                let group = (group_id, head.state_hash.as_str());
                refuse_group(storage, &api_origin, look, run, group, err);
                let _ = look.unreadable_groups.insert(head.state_hash.clone());
                let _ = trust.unreadable_groups.insert(group_id.to_owned());
                continue;
            }
        };
        let mut wraps = Vec::with_capacity(snapshot.member_envelopes.len());
        for envelope in snapshot.member_envelopes {
            wraps.push(WrappedMember {
                user_id: envelope.user_id,
                user_key_epoch: envelope.user_key_epoch,
                member_key_fingerprint: envelope.member_key_fingerprint,
            });
        }
        let _ = look
            .groups
            .insert(head.state_hash.clone(), Arc::from(wraps));
    }
    Ok(Progress::Done)
}
