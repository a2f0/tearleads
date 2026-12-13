//! Roster context assembly (`RosterProvisioningContext`) for `tearleads seed --roster`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::repos::org_read_model::{
    OrgContainerGrantRow, OrgDirectoryUserRow, OrgGroupMemberRow,
};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_read_model::{
    OrgReadModelReconcileOutcome, reconcile_organization_read_model,
};
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, PrincipalHeadRef,
    PrincipalProjectionEntry, PrincipalSigner, build_projection_member,
    parse_organization_authority_descriptor,
};
use tearleads_engine::auth::derive_organization_system_slot;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::roster::{
    GroupMetadataKey, RosterProvisioningContext, decrypt_group_metadata,
};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_host::account_store::NativeAccountStore;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
use crate::online_sync_keys::SyncKeyContext;
use crate::sync_transfer::PersonalAccountContext;
use crate::trace::Tracer;

const ORG_METADATA_SLOT_NAMESPACE: &str = "tearleads.organization-metadata";

/// Owned roster state prepared before borrowing [`RosterProvisioningContext`].
pub(crate) struct PreparedRosterState {
    pub(crate) owner_projection: PrincipalProjectionEntry,
    pub(crate) owner_encryption_target: MemberEncryptionTarget,
    pub(crate) admin_group_id: String,
    pub(crate) admin_group_head: PrincipalHeadRef,
    pub(crate) member_group_id: String,
    pub(crate) organization_policy: CurrentPrincipalPolicySnapshot,
    pub(crate) member_group_policy: CurrentPrincipalPolicySnapshot,
    pub(crate) existing_custom_groups: BTreeMap<String, CurrentPrincipalPolicySnapshot>,
    pub(crate) directory_users: Vec<OrgDirectoryUserRow>,
    pub(crate) group_members: Vec<OrgGroupMemberRow>,
    pub(crate) existing_grants: Vec<OrgContainerGrantRow>,
    pub(crate) known_member_targets: BTreeMap<String, MemberEncryptionTarget>,
    pub(crate) group_meta_container_id: String,
    pub(crate) group_meta_epoch_id: String,
    pub(crate) group_meta_kek: Zeroizing<[u8; 32]>,
}

impl PreparedRosterState {
    /// Borrows a [`RosterProvisioningContext`] referencing this state and owner keys.
    pub(crate) fn as_context<'a>(
        &'a self,
        organization_id: &'a str,
        api_origin: &'a str,
        account: &'a PersonalAccountContext,
        derived: &'a DerivedIdentity,
        now_iso: &'a str,
    ) -> RosterProvisioningContext<'a> {
        RosterProvisioningContext {
            organization_id,
            identity_trust_domain: api_origin,
            signer: PrincipalSigner {
                user_id: &account.author.signer_user_id,
                device_id: &account.author.signer_device_id,
                signing_public_key: &account.author.signer_public_key,
                signing_secret_key: &account.author.signer_secret_key,
            },
            owner_signing_private_key: &derived.keys.signing_secret_key,
            owner_encryption_secret_key: account
                .keys
                .own_latest_encryption_secret_key
                .as_deref()
                .map(Vec::as_slice),
            owner_projection: &self.owner_projection,
            owner_encryption_target: &self.owner_encryption_target,
            admin_group_id: &self.admin_group_id,
            admin_group_head: self.admin_group_head.clone(),
            member_group_id: &self.member_group_id,
            organization_policy: self.organization_policy.clone(),
            member_group_policy: self.member_group_policy.clone(),
            existing_custom_groups: self.existing_custom_groups.clone(),
            directory_users: self.directory_users.clone(),
            group_members: self.group_members.clone(),
            known_member_targets: self.known_member_targets.clone(),
            profile_document_ids: BTreeMap::new(),
            group_metadata_key: Some(GroupMetadataKey {
                organization_id,
                container_id: &self.group_meta_container_id,
                container_key_epoch_id: &self.group_meta_epoch_id,
                key_material: &self.group_meta_kek,
            }),
            signed_at: now_iso,
        }
    }
}

/// Reconciles organization read-model lanes, extracts verified principal policy
/// snapshots, resolves the Organization Metadata KEK, and decrypts existing
/// custom group names for `seed --roster`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_roster_state<H, HA, K>(
    store: &mut NativeAccountStore,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    account: &mut PersonalAccountContext,
    derived: &DerivedIdentity,
    api_origin: &str,
    now_iso: &str,
    tracer: &Tracer,
) -> Result<PreparedRosterState, CliError>
where
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let organization_id = account.author.organization_id.clone();
    let owner_user_id = account.author.signer_user_id.clone();
    let (directory_users, group_members, existing_grants) = tracer.span(
        "sync org read model",
        || match reconcile_organization_read_model(
            store.db_mut(),
            admin_client,
            &organization_id,
            &owner_user_id,
            now_iso,
        )? {
            OrgReadModelReconcileOutcome::Reconciled { snapshot, .. } => Ok((
                snapshot.directory_users,
                snapshot.group_members,
                snapshot.grants,
            )),
            OrgReadModelReconcileOutcome::AccessDenied => Err(CliError::Runtime(
                "seed --roster requires organization admin access to the personal organization."
                    .to_owned(),
            )),
        },
    )?;

    let organization_policy = account
        .keys
        .principal_policy_snapshots
        .get(&("organization".to_owned(), organization_id.clone()))
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing verified personal organization policy snapshot.".to_owned())
        })?;
    let descriptor =
        parse_organization_authority_descriptor(&organization_policy.payload_ciphertext)?;

    let admin_snap = account
        .keys
        .principal_policy_snapshots
        .get(&("group".to_owned(), descriptor.admin_group_id.clone()))
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing verified Admins group policy snapshot.".to_owned())
        })?;
    let member_group_policy = account
        .keys
        .principal_policy_snapshots
        .get(&("group".to_owned(), descriptor.member_group_id.clone()))
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing verified Members group policy snapshot.".to_owned())
        })?;

    let (group_meta_container_id, group_meta_epoch_id, group_meta_kek) =
        resolve_org_metadata_kek(account, &organization_id)?;
    let existing_custom_groups = collect_existing_custom_groups(
        &descriptor,
        &organization_id,
        &group_meta_container_id,
        &account.keys,
    );
    tracer.span("resolve existing member keys", || {
        resolve_existing_member_targets(
            &mut account.keys,
            store.db_mut(),
            sync_client,
            &owner_user_id,
            &organization_policy,
            &member_group_policy,
            &existing_custom_groups,
            now_iso,
        )
    })?;

    let owner_projection = build_projection_member(
        api_origin,
        &owner_user_id,
        "admin",
        &derived.keys.signing_public_key,
        &derived.keys.encapsulation_public_key,
    )?;
    let owner_encryption_target = account
        .keys
        .user_encryption_targets
        .get(&owner_user_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing owner user encryption target from device chain.".to_owned())
        })?;

    Ok(PreparedRosterState {
        owner_projection,
        owner_encryption_target,
        admin_group_id: descriptor.admin_group_id,
        admin_group_head: admin_snap.head,
        member_group_id: descriptor.member_group_id,
        organization_policy,
        member_group_policy,
        existing_custom_groups,
        directory_users,
        group_members,
        existing_grants,
        known_member_targets: account.keys.user_encryption_targets.clone(),
        group_meta_container_id,
        group_meta_epoch_id,
        group_meta_kek,
    })
}

fn resolve_org_metadata_kek(
    account: &PersonalAccountContext,
    organization_id: &str,
) -> Result<(String, String, Zeroizing<[u8; 32]>), CliError> {
    let slot = derive_organization_system_slot(ORG_METADATA_SLOT_NAMESPACE, organization_id)?;
    let meta_ctr = account
        .containers
        .iter()
        .find(|c| c.organization_id == organization_id && c.system_slot.as_deref() == Some(&slot))
        .ok_or_else(|| {
            CliError::Runtime("Missing Organization Metadata system container.".to_owned())
        })?;
    let proj = account
        .container_projections
        .get(&meta_ctr.id)
        .ok_or_else(|| {
            CliError::Runtime("Missing Organization Metadata container projection.".to_owned())
        })?;
    let epoch_id = proj
        .get("path")
        .and_then(Value::as_array)
        .and_then(|p| p.last())
        .and_then(|b| b.pointer("/state/containerKeyEpochId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CliError::Runtime(
                "Organization Metadata projection missing containerKeyEpochId.".to_owned(),
            )
        })?;
    let (_, kek) = account
        .keys
        .container_keks_by_epoch_id
        .get(epoch_id)
        .ok_or_else(|| {
            CliError::Runtime("Organization Metadata container KEK was not unwrapped.".to_owned())
        })?;
    Ok((meta_ctr.id.clone(), epoch_id.to_owned(), kek.clone()))
}

fn collect_existing_custom_groups(
    descriptor: &tearleads_engine::admin::policy_types::OrganizationAuthorityDescriptor,
    organization_id: &str,
    group_meta_container_id: &str,
    keys: &SyncKeyContext,
) -> BTreeMap<String, CurrentPrincipalPolicySnapshot> {
    let crypto = PureRustBulkCrypto;
    let mut existing_custom_groups = BTreeMap::new();
    for head in &descriptor.group_heads {
        if head.principal_id == descriptor.admin_group_id
            || head.principal_id == descriptor.member_group_id
        {
            continue;
        }
        let Some(snap) = keys
            .principal_policy_snapshots
            .get(&("group".to_owned(), head.principal_id.clone()))
            .cloned()
        else {
            continue;
        };
        if let Some(name) = try_decrypt_custom_group_name(
            crypto,
            organization_id,
            group_meta_container_id,
            keys,
            &head.principal_id,
            &snap.payload_ciphertext,
        ) {
            let _ = existing_custom_groups.insert(name, snap);
        }
    }
    existing_custom_groups
}

#[allow(clippy::too_many_arguments)]
fn resolve_existing_member_targets<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    owner_user_id: &str,
    organization_policy: &CurrentPrincipalPolicySnapshot,
    member_group_policy: &CurrentPrincipalPolicySnapshot,
    existing_custom_groups: &BTreeMap<String, CurrentPrincipalPolicySnapshot>,
    now_iso: &str,
) -> Result<(), CliError>
where
    S: tearleads_client::ports::StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut member_ids_to_resolve = BTreeSet::new();
    for entry in organization_policy
        .projection
        .iter()
        .chain(member_group_policy.projection.iter())
        .chain(
            existing_custom_groups
                .values()
                .flat_map(|s| s.projection.iter()),
        )
    {
        if entry.user_id != owner_user_id {
            let _ = member_ids_to_resolve.insert(entry.user_id.clone());
        }
    }
    for uid in member_ids_to_resolve {
        keys.ensure_user_chain_resolved(storage, sync_client, &uid, now_iso)?;
    }
    Ok(())
}

fn try_decrypt_custom_group_name(
    crypto: PureRustBulkCrypto,
    organization_id: &str,
    meta_container_id: &str,
    keys: &SyncKeyContext,
    group_id: &str,
    payload: &str,
) -> Option<String> {
    for (epoch_id, (cid, kek)) in &keys.container_keks_by_epoch_id {
        if cid != meta_container_id {
            continue;
        }
        let key = GroupMetadataKey {
            organization_id,
            container_id: meta_container_id,
            container_key_epoch_id: epoch_id,
            key_material: kek,
        };
        if let Ok(name) = decrypt_group_metadata(&crypto, &key, group_id, payload) {
            return Some(name);
        }
    }
    None
}
