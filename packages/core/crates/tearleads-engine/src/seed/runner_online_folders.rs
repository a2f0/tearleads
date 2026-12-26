//! Online seeded folder hierarchy creation, group-grant commits, and folder
//! document upload orchestration for [`super::runner_online`].

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;

use crate::admin::http::AdminHttpClient;
use crate::blobs::BlobStorePort;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::container_metadata::{
    NamedContainerOutcome, create_or_fetch_named_container, ensure_container_metadata_committed,
    unique_child_folder_name,
};
use super::deterministic::{derive_stable_document_id, seed_folder_id, seed_local_id};
use super::documents::{ContinuityFolder, resolve_seed_document_for_account};
use super::held_containers::current_container_projection;
use super::roster::RosterProvisioningContext;
use super::roster_commit::grant_folder_groups_with_policy_commit;
use super::roster_rematerialize::RosterRematContext;
use super::runner_online::{SeedContinuityOnlineInput, SeedContinuityOnlineReport};
use super::runner_online_docs::seed_one_document_online;
use super::spec::{LoadedContinuityAssets, SeedAssetSource};

#[allow(clippy::too_many_arguments)]
pub(super) fn seed_folders_online<S, B, H, HA, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    folders: &[ContinuityFolder],
    prefix: &str,
    parent_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    group_policies_by_name: &mut tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    mut roster_opt: Option<&mut (
        &mut AdminHttpClient<'_, HA, K>,
        &mut RosterProvisioningContext<'_>,
    )>,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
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
        let path_key = format!("{prefix}folder/{folder_idx}");
        let folder_doc_total = folder.notes.len() + folder.files.len() + folder.calendars.len();
        on_progress(&format!(
            "seed folder \"{}\" ({folder_doc_total} document(s))",
            folder.name
        ));
        let Some((folder_id, mut folder_projection)) = ensure_online_folder(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            folder,
            parent_id,
            input,
            report,
        )?
        else {
            continue;
        };
        report
            .seeded_folder_ids_by_path
            .insert(path_key.clone(), folder_id.clone());

        if !group_policies_by_name.is_empty()
            && !folder.grants.is_empty()
            && let Some((admin_client, roster_ctx)) = roster_opt.as_deref_mut()
        {
            apply_online_folder_grants(
                storage,
                sync_client,
                admin_client,
                crypto,
                rng,
                held_citations,
                folder,
                &folder_id,
                &mut folder_projection,
                group_policies_by_name,
                roster_ctx,
                input,
                report,
                on_progress,
            )?;
        }

        report.folder_notes_seeded += folder.notes.len();
        report.folder_files_seeded += folder.files.len();
        report.folder_calendars_seeded += folder.calendars.len();
        seed_folder_documents_online(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            asset_source,
            held_citations,
            assets,
            folder,
            &folder_id,
            folder_doc_total,
            reference_date,
            resolve_assignee,
            input,
            timestamp_iso,
            report,
            on_progress,
        )?;
        seed_folders_online(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            asset_source,
            held_citations,
            assets,
            &folder.folders,
            &format!("{path_key}/"),
            &folder_id,
            reference_date,
            resolve_assignee,
            group_policies_by_name,
            roster_opt.as_deref_mut(),
            input,
            timestamp_iso,
            report,
            on_progress,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn seed_folder_documents_online<S, B, H, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    folder: &ContinuityFolder,
    folder_id: &str,
    folder_doc_total: usize,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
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
            input.signing_private_key,
            input.root_id,
            &assets.dataset_sha256,
            &doc_spec.key,
        )?;
        let doc_id = derive_stable_document_id(&local_id);
        let resolved_doc =
            resolve_seed_document_for_account(doc_spec, &doc_id, reference_date, resolve_assignee)?;
        let purged_before = report.documents_skipped_purged;
        seed_one_document_online(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            asset_source,
            held_citations,
            assets,
            &local_id,
            &resolved_doc,
            folder_id,
            input,
            timestamp_iso,
            report,
        )?;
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

#[allow(clippy::too_many_arguments)]
fn apply_online_folder_grants<S, H, HA, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    folder: &ContinuityFolder,
    folder_id: &str,
    folder_projection: &mut Value,
    group_policies_by_name: &mut tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    roster_ctx: &mut RosterProvisioningContext<'_>,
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
    on_progress(&format!(
        "seed folder \"{}\": ensuring {} group grant(s)",
        folder.name,
        folder.grants.len()
    ));
    let mut remat = RosterRematContext {
        storage,
        sync_client,
        held: held_citations,
        mutation_ctx: &input.mutation_ctx,
        container_projections: &mut input.container_projections,
        known_keks: &mut input.known_keks,
    };
    let added = grant_folder_groups_with_policy_commit(
        admin_client,
        &mut remat,
        crypto,
        rng,
        folder_id,
        folder_projection,
        &folder.grants,
        group_policies_by_name,
        &input.existing_grants,
        roster_ctx,
    )?;
    report.grants_created += added;
    if added > 0 {
        let _ = input
            .container_projections
            .insert(folder_id.to_owned(), folder_projection.clone());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn ensure_online_folder<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    folder: &ContinuityFolder,
    parent_id: &str,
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
    let folder_id = seed_folder_id(input.signing_private_key, parent_id, &folder.name)?;
    if let Some(existing) = get_container(storage, &folder_id)? {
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
            storage,
            sync_client,
            held_citations,
            &mut input.container_projections,
            &folder_id,
            &input.mutation_ctx,
        )?;
        let display_name = if let Some(name) = existing.display_name.as_deref() {
            name.to_owned()
        } else {
            unique_child_folder_name(storage, parent_id, &folder.name)?
        };
        ensure_container_metadata_committed(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            &folder_id,
            &proj,
            &display_name,
            folder.icon.as_deref(),
            &input.mutation_ctx,
            &mut input.known_keks,
        )?;
        return Ok(Some((folder_id, proj)));
    }
    let parent_proj = input
        .container_projections
        .get(parent_id)
        .cloned()
        .ok_or_else(|| {
            SeedError::InvalidSpec(format!(
                "missing parent container projection for {parent_id}"
            ))
        })?;
    let display_name = unique_child_folder_name(storage, parent_id, &folder.name)?;
    let proj = match create_or_fetch_named_container(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        parent_proj,
        &folder_id,
        None,
        &display_name,
        folder.icon.as_deref(),
        &input.mutation_ctx,
        &mut input.known_keks,
    )? {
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
