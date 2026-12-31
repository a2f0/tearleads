//! Schema-v10 co-admin delegated folder grant orchestration for `tearleads seed --roster`.

use std::collections::BTreeMap;

use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_client::repos::org_read_model::OrgContainerGrantRow;
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::group_metadata::{GroupMetadataKey, decrypt_group_metadata};
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, OrganizationAuthorityDescriptor,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::derive_peer_id;
use tearleads_engine::seed::deterministic::derive_member_recovery_key;
use tearleads_engine::seed::documents::ContinuityFolder;
use tearleads_engine::seed::roster::{
    RegisteredSeedMember, folder_grant_already_held, folder_user_grant_already_held,
};
use tearleads_engine::seed::spec::{SeedFolderGrant, SeedFolderGrantSubject};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::GroupPrincipalPolicyRef;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;

use crate::cmd_seed::{OnlineSeedOutput, SeedSessionParams};
use crate::cmd_seed_delegated_session::{CoAdminSessionInput, execute_co_admin_session};
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase};
use crate::online_sync_keys::{BootstrapSessionParams, CliSyncSession, SignerKeyQuery};
use crate::online_sync_orgs::sync_principal_and_unwrap;
use crate::recovery::pin_registered_member_identities;
use crate::seed_registrar::with_factory_session;
use crate::sync_transfer::PersonalAccountContext;
use crate::trace::Tracer;

/// Summary of delegated grants provisioned by organization co-admins.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct DelegatedGrantsReport {
    pub(crate) group_grants: usize,
    pub(crate) user_grants: usize,
}

/// Owner account coordinates needed to sign into co-admin sessions and verify
/// the owning organization.
#[derive(Clone, Copy)]
pub(crate) struct DelegatedOwnerRef<'a> {
    pub(crate) user_id: &'a str,
    pub(crate) signing_fp: &'a str,
    pub(crate) org_id: &'a str,
    pub(crate) signing_sk: &'a [u8],
}

/// Owner-side context needed to provision co-admin delegated grants.
pub(crate) struct DelegatedGrantsScope<'a> {
    pub(crate) target: TargetName,
    pub(crate) api_origin: &'a str,
    pub(crate) owner: DelegatedOwnerRef<'a>,
    pub(crate) org_metadata_container_id: &'a str,
    pub(crate) roster_profile_container_id: &'a str,
    pub(crate) pre_existing_grants: &'a [OrgContainerGrantRow],
    pub(crate) registered_members: &'a StringMap<RegisteredSeedMember>,
    pub(crate) group_policies_by_name: &'a StringMap<GroupPrincipalPolicyRef>,
    pub(crate) folder_ids_by_path: &'a StringMap<String>,
}

pub(crate) struct PendingDelegatedGrant {
    pub(crate) folder_id: String,
    pub(crate) folder_name: String,
    pub(crate) grant: SeedFolderGrant,
}

/// Owner sync context passed into [`maybe_apply_delegated_admin_grants`].
pub(crate) struct OwnerDelegatedContext<'a, 'b, H: HttpPort + ?Sized, K: ClockPort + ?Sized> {
    pub(crate) store: &'a mut NativeAccountStore,
    pub(crate) client: &'a mut SyncHttpClient<'b, H, K>,
    pub(crate) account: &'a mut PersonalAccountContext,
}

/// Co-admin identity coordinates for delegated session bootstrap and signing.
#[derive(Clone, Copy)]
pub(crate) struct CoAdminIdentity<'a> {
    pub(crate) derived: &'a DerivedIdentity,
    pub(crate) user_id: &'a str,
}

/// Runs co-admin delegated grants when `--roster` is enabled, updates `online.report`
/// totals, and refreshes the owner's sync session with co-admin signer chains
/// and updated organization/group policies.
pub(crate) fn maybe_apply_delegated_admin_grants<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    F: HttpPortFactory,
    I: CliIo,
>(
    owner: &mut OwnerDelegatedContext<'_, '_, H, K>,
    online: &mut OnlineSeedOutput,
    http_factory: &F,
    params: &SeedSessionParams<'_>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let (Some(roster), Some(meta_cid), Some(profile_cid)) = (
        online.report.roster.as_ref(),
        online.org_metadata_container_id.as_deref(),
        online.roster_profile_container_id.as_deref(),
    ) else {
        return Ok(());
    };
    let scope = DelegatedGrantsScope {
        target: params.target,
        api_origin: params.api_origin,
        owner: DelegatedOwnerRef {
            user_id: &owner.account.author.signer_user_id,
            signing_fp: &params.derived.signing_fingerprint,
            org_id: &owner.account.author.organization_id,
            signing_sk: &params.derived.keys.signing_secret_key,
        },
        org_metadata_container_id: meta_cid,
        roster_profile_container_id: profile_cid,
        pre_existing_grants: &online.pre_existing_grants,
        registered_members: &roster.registered_members,
        group_policies_by_name: &roster.group_policies_by_name,
        folder_ids_by_path: &online.report.seeded_folder_ids_by_path,
    };
    let delegated = tracer.span("apply delegated admin grants", || {
        apply_delegated_admin_grants(
            http_factory,
            &scope,
            params.folders_spec,
            params.now_iso,
            tracer,
            io,
        )
    })?;
    online.report.grants_created += delegated.group_grants;
    online.report.user_grants_created += delegated.user_grants;
    if delegated.group_grants > 0 || delegated.user_grants > 0 {
        let org_id = owner.account.author.organization_id.clone();
        for admin_cid in &params.assets.spec.admins {
            if let Some(member) = roster.registered_members.get(admin_cid) {
                owner.account.sync.ensure_user_chain_resolved(
                    owner.store.db_mut(),
                    owner.client,
                    &org_id,
                    &member.user_id,
                    params.now_iso,
                )?;
            }
        }
        sync_principal_and_unwrap(
            &mut owner.account.sync,
            owner.store.db_mut(),
            owner.client,
            &org_id,
            "organization",
            &org_id,
            params.now_iso,
        )?;
    }
    Ok(())
}

/// Applies every pending delegated folder grant (`grant.granted_by.is_some()`),
/// signing in once per co-admin who still has at least one unapplied grant.
pub(crate) fn apply_delegated_admin_grants<F: HttpPortFactory, I: CliIo>(
    http_factory: &F,
    scope: &DelegatedGrantsScope<'_>,
    folders: &[ContinuityFolder],
    now_iso: &str,
    tracer: &Tracer,
    io: &mut I,
) -> Result<DelegatedGrantsReport, CliError> {
    let mut admin_order: Vec<String> = Vec::new();
    let mut pending_by_admin: BTreeMap<String, Vec<PendingDelegatedGrant>> = BTreeMap::new();
    collect_pending_delegated_grants(folders, "", scope, &mut admin_order, &mut pending_by_admin);
    if admin_order.is_empty() {
        return Ok(DelegatedGrantsReport::default());
    }

    let mut report = DelegatedGrantsReport::default();
    let total_admins = admin_order.len();
    for (idx, admin_contact_id) in admin_order.into_iter().enumerate() {
        let Some(tasks) = pending_by_admin.remove(&admin_contact_id) else {
            continue;
        };
        tracer.event(&format!(
            "applying delegated grants as co-admin {admin_contact_id} ({}/{total_admins}, {} grant(s))",
            idx + 1,
            tasks.len()
        ));
        let recovery_key = derive_member_recovery_key(scope.owner.signing_sk, &admin_contact_id)?;
        let admin_derived = derive_identity_from_phrase(&recovery_key)?;
        let sub = run_co_admin_delegated_grants(
            http_factory,
            scope,
            &admin_derived,
            &tasks,
            now_iso,
            tracer,
            io,
        )?;
        report.group_grants += sub.group_grants;
        report.user_grants += sub.user_grants;
    }
    Ok(report)
}

pub(crate) fn collect_pending_delegated_grants(
    folders: &[ContinuityFolder],
    prefix: &str,
    scope: &DelegatedGrantsScope<'_>,
    admin_order: &mut Vec<String>,
    by_admin: &mut BTreeMap<String, Vec<PendingDelegatedGrant>>,
) {
    for (idx, folder) in folders.iter().enumerate() {
        let path_key = format!("{prefix}folder/{idx}");
        if let Some(folder_id) = scope.folder_ids_by_path.get(&path_key) {
            for grant in &folder.grants {
                let Some(ref admin_id) = grant.granted_by else {
                    continue;
                };
                if grant_already_in_existing(folder_id, grant, scope) {
                    continue;
                }
                if !by_admin.contains_key(admin_id) {
                    admin_order.push(admin_id.clone());
                }
                by_admin
                    .entry(admin_id.clone())
                    .or_default()
                    .push(PendingDelegatedGrant {
                        folder_id: folder_id.clone(),
                        folder_name: folder.name.clone(),
                        grant: grant.clone(),
                    });
            }
        }
        collect_pending_delegated_grants(
            &folder.folders,
            &format!("{path_key}/"),
            scope,
            admin_order,
            by_admin,
        );
    }
}

fn grant_already_in_existing(
    folder_id: &str,
    grant: &SeedFolderGrant,
    scope: &DelegatedGrantsScope<'_>,
) -> bool {
    match &grant.subject {
        SeedFolderGrantSubject::Group(group_name) => scope
            .group_policies_by_name
            .get(group_name)
            .is_some_and(|policy| {
                folder_grant_already_held(
                    scope.pre_existing_grants,
                    folder_id,
                    &policy.principal_id,
                    grant.access,
                )
            }),
        SeedFolderGrantSubject::User(contact_id) => scope
            .registered_members
            .get(contact_id)
            .is_some_and(|member| {
                folder_user_grant_already_held(
                    scope.pre_existing_grants,
                    folder_id,
                    &member.user_id,
                    grant.access,
                )
            }),
    }
}

fn run_co_admin_delegated_grants<F: HttpPortFactory, I: CliIo>(
    http_factory: &F,
    scope: &DelegatedGrantsScope<'_>,
    admin_derived: &DerivedIdentity,
    tasks: &[PendingDelegatedGrant],
    now_iso: &str,
    tracer: &Tracer,
    io: &mut I,
) -> Result<DelegatedGrantsReport, CliError> {
    let clock = NativeClock;
    let now_ms = i64::try_from(clock.now_ms()).unwrap_or(i64::MAX);
    with_factory_session(
        http_factory,
        scope.api_origin,
        admin_derived,
        None,
        tracer,
        io,
        |client, auth, rng, _io| {
            let mut store = NativeAccountStore::open_ephemeral(
                scope.target,
                &admin_derived.signing_fingerprint,
                now_ms,
            )?;
            let run_res = execute_co_admin_session(
                &mut store,
                client,
                rng,
                http_factory,
                &CoAdminSessionInput {
                    auth,
                    scope,
                    admin_derived,
                    tasks,
                    now_iso,
                    tracer,
                },
            );
            store.close_now();
            run_res
        },
    )
}

pub(crate) fn bootstrap_co_admin_session<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut NativeRng,
    scope: &DelegatedGrantsScope<'_>,
    admin: CoAdminIdentity<'_>,
    now_iso: &str,
) -> Result<CliSyncSession, CliError> {
    let crypto = PureRustBulkCrypto;
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let org_id = scope.owner.org_id;
    let mut session = CliSyncSession::bootstrap(
        store.db_mut(),
        client,
        &crypto,
        BootstrapSessionParams {
            derived: admin.derived,
            own_user_id: admin.user_id,
            organization_id: org_id,
            own_peer_id: derive_peer_id(&peer_seed),
            now_iso,
        },
    )?;
    pin_registered_member_identities(
        store.db_mut(),
        client.api_origin(),
        scope.registered_members,
        now_iso,
    )?;
    let _ = session.resolve_signer_key(
        store.db_mut(),
        client,
        SignerKeyQuery::new(
            org_id,
            scope.owner.user_id,
            &format!("signing-key:{}", scope.owner.signing_fp),
            scope.owner.signing_fp,
        ),
        now_iso,
    )?;
    sync_principal_and_unwrap(
        &mut session,
        store.db_mut(),
        client,
        org_id,
        "organization",
        org_id,
        now_iso,
    )?;
    Ok(session)
}

pub(crate) fn collect_existing_custom_groups(
    descriptor: &OrganizationAuthorityDescriptor,
    organization_id: &str,
    group_meta_container_id: &str,
    sync: &CliSyncSession,
) -> StringMap<CurrentPrincipalPolicySnapshot> {
    let crypto = PureRustBulkCrypto;
    let mut existing_custom_groups = StringMap::new();
    for head in &descriptor.group_heads {
        if head.principal_id == descriptor.admin_group_id
            || head.principal_id == descriptor.member_group_id
        {
            continue;
        }
        let Some(snap) = sync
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
            sync,
            &head.principal_id,
            &snap.payload_ciphertext,
        ) {
            let _ = existing_custom_groups.insert(name, snap);
        }
    }
    existing_custom_groups
}

fn try_decrypt_custom_group_name(
    crypto: PureRustBulkCrypto,
    organization_id: &str,
    meta_container_id: &str,
    sync: &CliSyncSession,
    group_id: &str,
    payload: &str,
) -> Option<String> {
    for (epoch_id, kek) in sync.executor.known_container_keks() {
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
