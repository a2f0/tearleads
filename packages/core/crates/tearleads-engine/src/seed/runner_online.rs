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
    create_or_fetch_named_container, ensure_container_metadata_committed, unique_child_folder_name,
};
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, seed_folder_id, seed_system_container_id,
};
use super::documents::{
    ContinuityFolder, continuity_documents, continuity_folders, continuity_groups,
};
use super::refusals_remote_helpers::fetch_verified_container_projection;
use super::roster::{
    MemberRegistrar, RosterProvisioningContext, RosterSeedReport, grant_folder_groups,
    provision_roster_groups,
};
use super::runner::resolve_contacts_slots_and_existing;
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
    /// Attachments uploaded & bound via multipart staging.
    pub attachments_uploaded: usize,
    /// Newly created folders on the API.
    pub folders_created: usize,
    /// Existing folders reused.
    pub folders_existing: usize,
    /// Seeded folders moved out of their expected parent and left unchanged.
    pub folders_left: usize,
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
        let r =
            provision_roster_groups(admin_client, crypto, rng, *registrar, &groups, roster_ctx)?;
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
            &assets,
            &doc_spec,
            container_id,
            &input,
            &timestamp_iso,
            &mut report,
        )?;
    }

    let folders = continuity_folders(&assets.spec, &reference_date)?;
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
        &group_policies_by_name,
        &mut input,
        &timestamp_iso,
        &mut report,
    )?;

    Ok(report)
}

fn ensure_contacts_container_online<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    input: &mut SeedContinuityOnlineInput<'_>,
) -> Result<String, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (existing, active_slot) = resolve_contacts_slots_and_existing(
        storage,
        input.root_id,
        input.signing_private_key,
        input.epoch1_user_encryption_secret_key,
    )?;
    if let Some(existing_id) = existing {
        let proj = if let Some(cached) = input.container_projections.get(&existing_id).cloned() {
            cached
        } else {
            let fetched = fetch_verified_container_projection(
                sync_client,
                &existing_id,
                held_citations,
                &input.mutation_ctx,
            )?;
            input
                .container_projections
                .insert(existing_id.clone(), fetched.clone());
            fetched
        };
        ensure_container_metadata_committed(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            &existing_id,
            &proj,
            CONTACTS_CONTAINER_NAME,
            Some(CONTACTS_CONTAINER_ICON),
            &input.mutation_ctx,
            &mut input.known_keks,
        )?;
        return Ok(existing_id);
    }
    let contacts_id =
        seed_system_container_id(input.signing_private_key, input.root_id, "contacts")?;
    let (proj, _) = create_or_fetch_named_container(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        input.root_projection.clone(),
        &contacts_id,
        Some(&active_slot),
        CONTACTS_CONTAINER_NAME,
        Some(CONTACTS_CONTAINER_ICON),
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;
    input
        .container_projections
        .insert(contacts_id.clone(), proj);
    Ok(contacts_id)
}

#[allow(clippy::too_many_arguments)]
fn seed_folders_online<S, B, H, C, R, K, A>(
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
    group_policies_by_name: &BTreeMap<String, GroupPrincipalPolicyRef>,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityOnlineReport,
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

        if !group_policies_by_name.is_empty() && !folder.grants.is_empty() {
            let added = grant_folder_groups(
                storage,
                sync_client,
                crypto,
                rng,
                held_citations,
                &folder_id,
                &mut folder_projection,
                &folder.grants,
                group_policies_by_name,
                &input.existing_grants,
                &input.mutation_ctx,
                &mut input.known_keks,
            )?;
            report.grants_created += added;
            if added > 0 {
                input
                    .container_projections
                    .insert(folder_id.clone(), folder_projection);
            }
        }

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
    let (proj, created_new) = create_or_fetch_named_container(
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
    )?;
    if created_new {
        report.folders_created += 1;
    } else {
        report.folders_existing += 1;
    }
    input
        .container_projections
        .insert(folder_id.clone(), proj.clone());
    Ok(Some((folder_id, proj)))
}
