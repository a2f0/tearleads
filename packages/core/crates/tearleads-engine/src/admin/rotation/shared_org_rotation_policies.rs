//! The signed policies that [`super::shared_org_rotation`] reads.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};

use super::personal_org_rotation_acks::PolicyReadScope;
use super::personal_org_rotation_trust::{
    ResolvedRotationTrust, load_group_summary, load_org_and_descriptor,
};
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_types::OrganizationAuthorityDescriptor;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::ids::OrganizationId;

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
    let scope = PolicyReadScope {
        organization_id: OrganizationId::new(organization_id),
        now_iso,
        now_epoch_ms,
    };
    let admins = load_group_summary(
        storage,
        client,
        trust,
        &scope.group(&descriptor, &descriptor.admin_group_id, None),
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
    let scope = PolicyReadScope {
        organization_id: OrganizationId::new(&organization.summary.head.principal_id),
        now_iso,
        now_epoch_ms,
    };
    load_group_summary(
        storage,
        client,
        trust,
        &scope.group(
            &organization.descriptor,
            group_id,
            Some(&organization.admins),
        ),
    )
}
