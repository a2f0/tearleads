//! Online API Continuity seeding orchestrator (contacts container, folder
//! hierarchy, optional `--roster` provisioning + folder group grants, and
//! document/attachment uploads).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::org_read_model::OrgContainerGrantRow;
use zeroize::Zeroizing;

use crate::admin::http::AdminHttpClient;
use crate::blobs::BlobStorePort;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationContext, GroupPrincipalPolicyRef};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::calendar_resolve::format_utc_iso_date;
use super::container_metadata::{
    NamedContainerOutcome, create_or_fetch_named_container, ensure_contacts_container_online,
    ensure_container_metadata_committed, unique_child_folder_name,
};
use super::deterministic::seed_folder_id;
use super::documents::{
    ContinuityFolder, continuity_documents, continuity_folders, continuity_groups,
};
use super::refusals_remote_helpers::fetch_verified_container_projection;
use super::roster::{
    MemberRegistrar, RosterProvisioningContext, RosterSeedReport,
    provision_roster_groups_with_remat,
};
use super::roster_commit::grant_folder_groups_with_policy_commit;
use super::roster_rematerialize::RosterRematContext;
use super::runner_online_docs::seed_one_document_online;
use super::spec::{LoadedContinuityAssets, SeedAssetSource, load_continuity_assets};

/// Configuration for [`seed_continuity_online`].
pub struct SeedContinuityOnlineInput<'a> {
    /// Owning personal organization ID.
    pub organization_id: &'a str,
    /// Personal root container ID.
    pub root_id: &'a str,
    /// Verified writer projection of the personal root container.
    pub root_projection: Value,
    /// Root ML-DSA-87 signing private key.
    pub signing_private_key: &'a [u8],
    /// Optional epoch-1 user encryption secret key (preferred v2 Contacts slot).
    pub epoch1_user_encryption_secret_key: Option<&'a [u8]>,
    /// Container mutation context (author, caller keys, user/group targets, `now_iso`).
    pub mutation_ctx: ContainerMutationContext<'a>,
    /// Existing container projections indexed by `container_id` (populated as folders are created).
    pub container_projections: BTreeMap<String, Value>,
    /// Existing unwrapped container KEKs indexed by `containerKeyEpochId`.
    pub known_keks: BTreeMap<String, Zeroizing<[u8; 32]>>,
    /// Existing container grants for idempotent group-grant skipping.
    pub existing_grants: Vec<OrgContainerGrantRow>,
    /// Optional explicit `YYYY-MM-DD` anchor date for relative calendar events.
    pub reference_date: Option<&'a str>,
}

impl std::fmt::Debug for SeedContinuityOnlineInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedContinuityOnlineInput")
            .field("organization_id", &self.organization_id)
            .field("root_id", &self.root_id)
            .field("mutation_ctx", &self.mutation_ctx)
            .field("reference_date", &self.reference_date)
            .finish_non_exhaustive()
    }
}

/// Summary returned by [`seed_continuity_online`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SeedContinuityOnlineReport {
    /// Verified `datasetSha256`.
    pub dataset_sha256: String,
    /// Contacts system container ID.
    pub contacts_container_id: String,
    /// Newly created documents on the API.
    pub documents_created: usize,
    /// Existing documents skipped.
    pub documents_skipped_existing: usize,
    /// Purged documents skipped.
    pub documents_skipped_purged: usize,
    /// Root/contact documents skipped because they were already purged.
    pub root_documents_skipped_purged: usize,
    /// Attachments uploaded & bound via multipart staging.
    pub attachments_uploaded: usize,
    /// Newly created folders on the API.
    pub folders_created: usize,
    /// Existing folders reused.
    pub folders_existing: usize,
    /// Seeded folders moved out of their expected parent and left unchanged.
    pub folders_left: usize,
    /// Folder notes seeded (excluding skipped/left-alone subtrees).
    pub folder_notes_seeded: usize,
    /// Folder files seeded (excluding skipped/left-alone subtrees).
    pub folder_files_seeded: usize,
    /// Folder calendars seeded (excluding skipped/left-alone subtrees).
    pub folder_calendars_seeded: usize,
    /// Group grants created via `share_container`.
    pub grants_created: usize,
    /// Optional roster provisioning report when `--roster` was enabled.
    pub roster: Option<RosterSeedReport>,
}

/// Seeds the Continuity dataset online against the Tearleads API over
/// `StoragePort`, `BlobStorePort`, `HttpPort`, `BulkCryptoPort`, `RngPort`,
/// `ClockPort`, and `SeedAssetSource`, with optional `--roster` provisioning
/// via `admin::policy_mutations_ops` and `sync::mutations::share_container`.
///
/// Offline demo seeding ([`super::runner::seed_continuity_local`]) and online
/// API seeding must use separate SQLite databases.
///
/// # Errors
/// Returns [`SeedError`] on asset validation, HTTP/protocol, crypto, or storage error.
#[allow(clippy::too_many_arguments)]
pub fn seed_continuity_online<S, B, H, HA, C, R, K, A, M>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    clock: &K,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    mut input: SeedContinuityOnlineInput<'_>,
    mut roster_opt: Option<(
        &mut AdminHttpClient<'_, HA, K>,
        &mut M,
        &mut RosterProvisioningContext<'_>,
    )>,
) -> Result<SeedContinuityOnlineReport, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
    M: MemberRegistrar + ?Sized,
{
    let assets = load_continuity_assets(asset_source)?;
    let now_ms = clock.now_ms();
    let timestamp_iso = input.mutation_ctx.now_iso.to_owned();
    let reference_date = match input.reference_date {
        Some(d) => d.to_owned(),
        None => format_utc_iso_date(now_ms),
    };
    input
        .container_projections
        .entry(input.root_id.to_owned())
        .or_insert_with(|| input.root_projection.clone());

    let mut group_policies_by_name: BTreeMap<String, GroupPrincipalPolicyRef> = BTreeMap::new();
    let roster_report = if let Some((admin_client, registrar, roster_ctx)) = roster_opt.as_mut() {
        let groups = continuity_groups(&assets.spec)?;
        let mut remat = RosterRematContext {
            storage,
            sync_client,
            held: held_citations,
            mutation_ctx: &input.mutation_ctx,
            container_projections: &mut input.container_projections,
            known_keks: &mut input.known_keks,
        };
        let r = provision_roster_groups_with_remat(
            admin_client,
            Some(&mut remat),
            crypto,
            rng,
            *registrar,
            &groups,
            roster_ctx,
        )?;
        group_policies_by_name = r.group_policies_by_name.clone();
        Some(r)
    } else {
        None
    };

    let contacts_container_id = ensure_contacts_container_online(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        &mut input,
    )?;

    let mut report = SeedContinuityOnlineReport {
        dataset_sha256: assets.dataset_sha256.clone(),
        contacts_container_id: contacts_container_id.clone(),
        roster: roster_report,
        ..SeedContinuityOnlineReport::default()
    };

    for doc_spec in continuity_documents(&assets.spec)? {
        let container_id = if doc_spec.kind == "contact" {
            contacts_container_id.as_str()
        } else {
            input.root_id
        };
        seed_one_document_online(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            asset_source,
            held_citations,
            &assets,
            &doc_spec,
            container_id,
            &mut input,
            &timestamp_iso,
            &mut report,
        )?;
    }
    report.root_documents_skipped_purged = report.documents_skipped_purged;

    let folders = continuity_folders(&assets.spec, &reference_date)?;
    let mut folder_roster_opt = roster_opt
        .as_mut()
        .map(|(admin_client, _, roster_ctx)| (&mut **admin_client, &mut **roster_ctx));
    seed_folders_online(
        storage,
        blob_store,
        sync_client,
        crypto,
        rng,
        asset_source,
        held_citations,
        &assets,
        &folders,
        input.root_id,
        &mut group_policies_by_name,
        folder_roster_opt.as_mut(),
        &mut input,
        &timestamp_iso,
        &mut report,
    )?;

    Ok(report)
}

#[allow(clippy::too_many_arguments)]
fn seed_folders_online<S, B, H, HA, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    folders: &[ContinuityFolder],
    parent_id: &str,
    group_policies_by_name: &mut BTreeMap<String, GroupPrincipalPolicyRef>,
    mut roster_opt: Option<&mut (
        &mut AdminHttpClient<'_, HA, K>,
        &mut RosterProvisioningContext<'_>,
    )>,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityOnlineReport,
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
    for folder in folders {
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

        if !group_policies_by_name.is_empty()
            && !folder.grants.is_empty()
            && let Some((admin_client, roster_ctx)) = roster_opt.as_deref_mut()
        {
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
                &folder_id,
                &mut folder_projection,
                &folder.grants,
                group_policies_by_name,
                &input.existing_grants,
                roster_ctx,
            )?;
            report.grants_created += added;
            if added > 0 {
                let _ = input
                    .container_projections
                    .insert(folder_id.clone(), folder_projection);
            }
        }

        report.folder_notes_seeded += folder.notes.len();
        report.folder_files_seeded += folder.files.len();
        report.folder_calendars_seeded += folder.calendars.len();
        let docs_iter = folder
            .notes
            .iter()
            .map(|n| &n.document)
            .chain(folder.files.iter().map(|f| &f.document))
            .chain(folder.calendars.iter());
        for doc_spec in docs_iter {
            seed_one_document_online(
                storage,
                blob_store,
                sync_client,
                crypto,
                rng,
                asset_source,
                held_citations,
                assets,
                doc_spec,
                &folder_id,
                input,
                timestamp_iso,
                report,
            )?;
        }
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
            &folder_id,
            group_policies_by_name,
            roster_opt.as_deref_mut(),
            input,
            timestamp_iso,
            report,
        )?;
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
        let proj = if let Some(cached) = input.container_projections.get(&folder_id).cloned() {
            cached
        } else {
            let fetched = fetch_verified_container_projection(
                sync_client,
                &folder_id,
                held_citations,
                &input.mutation_ctx,
            )?;
            input
                .container_projections
                .insert(folder_id.clone(), fetched.clone());
            fetched
        };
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
            None,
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
        None,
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
