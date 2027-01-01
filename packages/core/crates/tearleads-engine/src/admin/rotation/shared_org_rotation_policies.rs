//! The signed policies that [`super::shared_org_rotation`] reads.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};

use super::personal_org_rotation_acks::GroupSummaryRead;
use super::personal_org_rotation_trust::{
    ResolvedRotationTrust, find_group_head_hash, load_group_summary, load_org_and_descriptor,
};
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_types::OrganizationAuthorityDescriptor;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::ids::{OrganizationId, PrincipalId, StateHash};

pub(super) struct LoadedOrganization {
    pub(super) summary: VerifiedPrincipalHistorySummary,
    pub(super) descriptor: OrganizationAuthorityDescriptor,
    pub(super) admins: VerifiedPrincipalHistorySummary,
}

pub(super) struct LoadOrganizationError {
    pub(super) admin_group_id: Option<String>,
    pub(super) error: SyncError,
}

pub(super) fn load_organization<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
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
        &GroupSummaryRead {
            organization_id: OrganizationId::new(organization_id),
            group_id: PrincipalId::new(&descriptor.admin_group_id),
            pinned_state_hash: find_group_head_hash(&descriptor, &descriptor.admin_group_id)
                .map(StateHash::new),
            external_authority: None,
            now_iso,
            now_epoch_ms,
        },
    )
    .map_err(|error| {
        Box::new(LoadOrganizationError {
            admin_group_id: Some(descriptor.admin_group_id.clone()),
            error,
        })
    })?;
    Ok(LoadedOrganization {
        summary,
        descriptor,
        admins,
    })
}

pub(super) fn load_group<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    trust: &ResolvedRotationTrust,
    organization: &LoadedOrganization,
    group_id: &str,
    now_iso: &str,
    now_epoch_ms: i64,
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
        &GroupSummaryRead {
            organization_id: OrganizationId::new(&organization.summary.head.principal_id),
            group_id: PrincipalId::new(group_id),
            pinned_state_hash: find_group_head_hash(&organization.descriptor, group_id)
                .map(StateHash::new),
            external_authority: Some(&organization.admins),
            now_iso,
            now_epoch_ms,
        },
    )
}
