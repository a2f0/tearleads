//! Online seeded folder hierarchy creation, group-grant commits, and folder
//! document upload orchestration for [`super::runner_online`].

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_core::canonical::StringMap;

use crate::admin::http::AdminHttpClient;
use crate::blobs::BlobStorePort;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::mutations::{ContainerMutationContext, GroupPrincipalPolicyRef};

use super::SeedError;
use super::container_metadata::{
    ContainerDisplayTarget, NamedContainerOutcome, NamedContainerTarget,
    create_or_fetch_named_container, ensure_container_metadata_committed, unique_child_folder_name,
};
use super::deterministic::{derive_stable_document_id, seed_folder_id, seed_local_id};
use super::documents::{ContinuityFolder, resolve_seed_document_for_account};
use super::held_containers::current_container_projection;
use super::roster::RosterProvisioningContext;
use super::roster_admins::{
    FolderUserGrantRequest, grant_folder_user_online, member_target_to_user_encryption_target,
};
use super::roster_commit::{
    FolderGroupPolicyCommitTarget, RosterOnlineMutationState,
    grant_folder_groups_with_policy_commit,
};
use super::roster_rematerialize::{RosterRematContext, merge_group_policies_with_named};
use super::runner_online::{
    OnlineAccountResolver, OnlineSeedCtx, SeedContinuityOnlineInput, SeedContinuityOnlineReport,
};
use super::runner_online_docs::seed_one_document_online;
use super::spec::{SeedAssetSource, SeedFolderGrant, SeedFolderGrantSubject};

/// Parent folder and positional path prefix for recursive online folder seeding.
#[derive(Clone, Copy)]
pub(super) struct FolderTreeScope<'a> {
    pub(super) prefix: &'a str,
    pub(super) parent_id: &'a str,
}

/// Group policy cache and optional roster admin handles used when applying
/// folder grants during online seeding.
pub(super) struct OnlineFolderGrantState<'a, 'h, 'r, HA, K>
where
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    pub(super) group_policies_by_name: &'a mut StringMap<GroupPrincipalPolicyRef>,
    pub(super) roster_opt: Option<(
        &'a mut AdminHttpClient<'h, HA, K>,
        &'a mut RosterProvisioningContext<'r>,
    )>,
}

struct FolderGrantTarget<'a> {
    folder: &'a ContinuityFolder,
    folder_id: &'a str,
    projection: &'a mut Value,
}

pub(super) fn seed_folders_online<S, B, H, HA, C, R, K, A>(
    ctx: &mut OnlineSeedCtx<'_, '_, '_, S, B, H, C, R, K, A>,
    folders: &[ContinuityFolder],
    scope: FolderTreeScope<'_>,
    resolver: &OnlineAccountResolver<'_>,
    grants: &mut OnlineFolderGrantState<'_, '_, '_, HA, K>,
    report: &mut SeedContinuityOnlineReport,
    on_progress: &mut dyn FnMut(&str),
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    for (folder_idx, folder) in folders.iter().enumerate() {
        let path_key = format!("{}folder/{folder_idx}", scope.prefix);
        let folder_doc_total = folder.notes.len() + folder.files.len() + folder.calendars.len();
        on_progress(&format!(
            "seed folder \"{}\" ({folder_doc_total} document(s))",
            folder.name
        ));
        let Some((folder_id, mut folder_projection)) = ensure_online_folder(
            &mut ctx.exec.lane,
            folder,
            scope.parent_id,
            grants.group_policies_by_name,
            ctx.exec.input,
            report,
        )?
        else {
            continue;
        };
        report
            .seeded_folder_ids_by_path
            .insert(path_key.clone(), folder_id.clone());

        if !folder.grants.is_empty() {
            let mut target = FolderGrantTarget {
                folder,
                folder_id: &folder_id,
                projection: &mut folder_projection,
            };
            apply_online_folder_grants(
                &mut ctx.exec.lane,
                &mut target,
                grants,
                ctx.exec.input,
                report,
                on_progress,
            )?;
        }

        report.folder_notes_seeded += folder.notes.len();
        report.folder_files_seeded += folder.files.len();
        report.folder_calendars_seeded += folder.calendars.len();
        seed_folder_documents_online(
            ctx,
            folder,
            &folder_id,
            folder_doc_total,
            resolver,
            report,
            on_progress,
        )?;
        seed_folders_online(
            ctx,
            &folder.folders,
            FolderTreeScope {
                prefix: &format!("{path_key}/"),
                parent_id: &folder_id,
            },
            resolver,
            grants,
            report,
            on_progress,
        )?;
    }
    Ok(())
}

fn seed_folder_documents_online<S, B, H, C, R, K, A>(
    ctx: &mut OnlineSeedCtx<'_, '_, '_, S, B, H, C, R, K, A>,
    folder: &ContinuityFolder,
    folder_id: &str,
    folder_doc_total: usize,
    resolver: &OnlineAccountResolver<'_>,
    report: &mut SeedContinuityOnlineReport,
    on_progress: &mut dyn FnMut(&str),
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let docs_iter = folder
        .notes
        .iter()
        .map(|n| &n.document)
        .chain(folder.files.iter().map(|f| &f.document))
        .chain(folder.calendars.iter().map(|c| &c.document));
    for (idx, doc_spec) in docs_iter.enumerate() {
        on_progress(&format!(
            "seed folder \"{}\" document {}/{folder_doc_total}: {}",
            folder.name,
            idx + 1,
            doc_spec.key
        ));
        let local_id = seed_local_id(
            ctx.exec.input.signing_private_key,
            ctx.exec.input.root_id,
            &ctx.assets.dataset_sha256,
            &doc_spec.key,
        )?;
        let doc_id = derive_stable_document_id(&local_id);
        let resolved_doc = resolve_seed_document_for_account(
            doc_spec,
            &doc_id,
            resolver.reference_date,
            resolver.resolve_assignee,
        )?;
        let purged_before = report.documents_skipped_purged;
        seed_one_document_online(ctx, &local_id, &resolved_doc, folder_id, report)?;
        if report.documents_skipped_purged == purged_before
            && let Some(ref sym_id) = doc_spec.id
        {
            report
                .seeded_document_ids_by_symbolic_id
                .insert(sym_id.clone(), doc_id);
        }
    }
    Ok(())
}

fn apply_online_folder_grants<S, H, HA, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    target: &mut FolderGrantTarget<'_>,
    grants: &mut OnlineFolderGrantState<'_, '_, '_, HA, K>,
    input: &mut SeedContinuityOnlineInput<'_>,
    report: &mut SeedContinuityOnlineReport,
    on_progress: &mut dyn FnMut(&str),
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some((admin_client, roster_ctx)) = grants.roster_opt.as_mut() else {
        return Ok(());
    };
    let owner_group_grants: Vec<SeedFolderGrant> = target
        .folder
        .grants
        .iter()
        .filter(|g| g.granted_by.is_none() && matches!(g.subject, SeedFolderGrantSubject::Group(_)))
        .cloned()
        .collect();
    let owner_user_grants: Vec<(&str, super::spec::SeedFolderAccess)> = target
        .folder
        .grants
        .iter()
        .filter(|g| g.granted_by.is_none())
        .filter_map(|g| match &g.subject {
            SeedFolderGrantSubject::User(cid) => Some((cid.as_str(), g.access)),
            SeedFolderGrantSubject::Group(_) => None,
        })
        .collect();
    if owner_group_grants.is_empty() && owner_user_grants.is_empty() {
        return Ok(());
    }
    on_progress(&format!(
        "seed folder \"{}\": ensuring {} owner grant(s)",
        target.folder.name,
        owner_group_grants.len() + owner_user_grants.len()
    ));
    if !owner_group_grants.is_empty() {
        let mut remat_policies = merge_group_policies_with_named(
            input.mutation_ctx.group_policies,
            grants.group_policies_by_name,
        );
        let mut remat = RosterRematContext::new(
            lane.storage,
            lane.client,
            lane.held_citations,
            &input.mutation_ctx,
            &mut remat_policies,
            &mut input.container_projections,
            &mut input.known_keks,
        );
        let mut commit_target = FolderGroupPolicyCommitTarget {
            folder_id: target.folder_id,
            folder_projection: target.projection,
            grants: &owner_group_grants,
            existing_grants: &input.existing_grants,
        };
        let added = grant_folder_groups_with_policy_commit(
            *admin_client,
            &mut remat,
            lane.crypto,
            lane.rng,
            &mut commit_target,
            grants.group_policies_by_name,
            roster_ctx,
        )?;
        report.grants_created += added;
        if added > 0 {
            let _ = input
                .container_projections
                .insert(target.folder_id.to_owned(), target.projection.clone());
        }
    }
    apply_owner_user_grants(
        lane,
        target,
        &owner_user_grants,
        grants.group_policies_by_name,
        roster_ctx,
        input,
        report,
    )
}

fn apply_owner_user_grants<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    target: &mut FolderGrantTarget<'_>,
    owner_user_grants: &[(&str, super::spec::SeedFolderAccess)],
    group_policies_by_name: &StringMap<GroupPrincipalPolicyRef>,
    roster_ctx: &mut RosterProvisioningContext<'_>,
    input: &mut SeedContinuityOnlineInput<'_>,
    report: &mut SeedContinuityOnlineReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    for &(contact_id, access) in owner_user_grants {
        let member = report
            .roster
            .as_ref()
            .and_then(|r| r.registered_members.get(contact_id))
            .ok_or_else(|| {
                SeedError::InvalidSpec(format!(
                    "Direct grant recipient {contact_id} was not provisioned."
                ))
            })?;
        let recipient = member_target_to_user_encryption_target(&member.to_encryption_target())?;
        let merged_policies = merge_group_policies_with_named(
            input.mutation_ctx.group_policies,
            group_policies_by_name,
        );
        let user_grant_ctx = ContainerMutationContext {
            group_policies: &merged_policies,
            ..input.mutation_ctx
        };
        let mut state = RosterOnlineMutationState {
            mutation_ctx: &user_grant_ctx,
            container_projections: &mut input.container_projections,
            known_keks: &mut input.known_keks,
        };
        let request = FolderUserGrantRequest {
            folder_id: target.folder_id,
            recipient: &recipient,
            access,
            existing_grants: &input.existing_grants,
        };
        let added =
            grant_folder_user_online(lane, &mut state, &request, target.projection, roster_ctx)?;
        if added {
            report.user_grants_created += 1;
        }
    }
    Ok(())
}

fn ensure_online_folder<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    folder: &ContinuityFolder,
    parent_id: &str,
    group_policies_by_name: &StringMap<GroupPrincipalPolicyRef>,
    input: &mut SeedContinuityOnlineInput<'_>,
    report: &mut SeedContinuityOnlineReport,
) -> Result<Option<(String, Value)>, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let merged_policies =
        merge_group_policies_with_named(input.mutation_ctx.group_policies, group_policies_by_name);
    let effective_ctx = ContainerMutationContext {
        group_policies: &merged_policies,
        ..input.mutation_ctx
    };
    let folder_id = seed_folder_id(input.signing_private_key, parent_id, &folder.name)?;
    if let Some(existing) = get_container(lane.storage, &folder_id)? {
        if existing.metadata_document_id.is_none() {
            return Err(SeedError::InvalidSpec(format!(
                "local seeded folder {folder_id} ({}) has no metadata_document_id; offline demo seeding and online API seeding must use separate databases",
                folder.name
            )));
        }
        if existing.parent_id.as_deref() != Some(parent_id) {
            report.folders_left += 1;
            return Ok(None);
        }
        report.folders_existing += 1;
        let proj = current_container_projection(
            lane.storage,
            lane.client,
            lane.held_citations,
            &mut input.container_projections,
            &folder_id,
            &effective_ctx,
        )?;
        let display_name = if let Some(name) = existing.display_name.as_deref() {
            name.to_owned()
        } else {
            unique_child_folder_name(lane.storage, parent_id, &folder.name)?
        };
        ensure_container_metadata_committed(
            lane,
            &folder_id,
            proj.as_value(),
            ContainerDisplayTarget {
                display_name: &display_name,
                icon: folder.icon.as_deref(),
            },
            &effective_ctx,
            &mut input.known_keks,
        )?;
        return Ok(Some((folder_id, proj.into_value())));
    }
    let mut parent_proj = input
        .container_projections
        .get(parent_id)
        .cloned()
        .ok_or_else(|| {
            SeedError::InvalidSpec(format!(
                "missing parent container projection for {parent_id}"
            ))
        })?;
    let display_name = unique_child_folder_name(lane.storage, parent_id, &folder.name)?;
    let outcome = create_or_fetch_named_container(
        lane,
        &mut parent_proj,
        &NamedContainerTarget {
            container_id: &folder_id,
            system_slot: None,
            display: ContainerDisplayTarget {
                display_name: &display_name,
                icon: folder.icon.as_deref(),
            },
        },
        &effective_ctx,
        &mut input.known_keks,
    )?;
    let _ = input
        .container_projections
        .insert(parent_id.to_owned(), parent_proj.clone());
    if parent_id == input.root_id {
        input.root_projection = parent_proj;
    }
    let proj = match outcome {
        NamedContainerOutcome::Created(p) => {
            report.folders_created += 1;
            p
        }
        NamedContainerOutcome::ExistingInPlace(p) => {
            report.folders_existing += 1;
            p
        }
        NamedContainerOutcome::MovedElsewhere(_) => {
            report.folders_left += 1;
            return Ok(None);
        }
    };
    input
        .container_projections
        .insert(folder_id.clone(), proj.clone());
    Ok(Some((folder_id, proj)))
}
