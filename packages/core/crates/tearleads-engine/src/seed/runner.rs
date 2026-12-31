//! Continuity seeding orchestrators for both local/demo offline seeding and
//! online API seeding over `StoragePort` + `BlobStorePort` + `HttpPort` +
//! `BulkCryptoPort` + `RngPort` + `ClockPort` + `SeedAssetSource`, plus
//! founding-seed verification (`foundingSeed.ts`).

use tearleads_core::canonical::StringMap;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::list_child_containers;

use crate::admin::http::AdminHttpClient;
use crate::blobs::BlobStorePort;
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::calendar_resolve::{format_utc_iso_date, format_utc_iso_timestamp};
use super::document_local_helpers::{
    LocalSeedContainersContext, create_seeded_containers_local_with_sync_mode,
};
use super::documents::{continuity_documents, continuity_folders, trash_seed_documents};
pub use super::documents_prepare::founding_seed_matches;
use super::roster::{MemberRegistrar, RosterProvisioningContext};
use super::runner_local_containers::{
    ensure_contacts_container_local, ensure_trash_container_local,
    reject_offline_only_on_synced_workspace,
};
use super::runner_local_docs::{seed_folder_contents_local, seed_one_document_local};
use super::runner_local_links::{apply_local_folder_links_and_primary_docs, encode_seeded_doc_ref};
use super::runner_local_owner::seed_owner_self_contact_local;
use super::runner_local_v9::ensure_local_org_profile_name;
pub use super::runner_online::{
    SeedContinuityOnlineInput, SeedContinuityOnlineReport, seed_continuity_online_with_progress,
};
use super::spec::{LoadedContinuityAssets, SeedAssetSource, load_continuity_assets};

/// Seeds the Continuity dataset online against the Tearleads API without
/// progress callbacks; see [`seed_continuity_online_with_progress`] for full
/// details and progress reporting.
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
    input: SeedContinuityOnlineInput<'_>,
    roster_opt: Option<(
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
    seed_continuity_online_with_progress(
        storage,
        blob_store,
        sync_client,
        crypto,
        rng,
        clock,
        asset_source,
        held_citations,
        input,
        roster_opt,
        &mut |_| {},
    )
}

/// Persistence mode for [`seed_continuity_local`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LocalSeedSyncMode {
    /// Device-first syncable seeding (default): enqueues `container.create`
    /// intents for seeded folders and system containers, leaves newly created
    /// documents at `document_id: None` with `QueuedLocal` initial updates and
    /// `document_pending_attachments`, and queues `document.placement` intents
    /// for multi-folder links so background sync uploads everything cleanly.
    #[default]
    DeviceFirstSync,
    /// Offline-only seeding for isolated non-synced databases: writes
    /// `defer_remote_sync: true` folders and pre-assigned deterministic
    /// `document_id`s without upload queues. Refused if the database holds
    /// remote-synced containers (`server_created_at IS NOT NULL`).
    OfflineOnly,
}

/// Configuration for [`seed_continuity_local`] (browser demo or offline local seeding).
#[derive(Clone)]
pub struct SeedContinuityLocalInput<'a> {
    /// Owning personal organization ID.
    pub organization_id: &'a str,
    /// Personal root container ID.
    pub root_id: &'a str,
    /// Authenticated writer user ID stamped on row attribution.
    pub writer_user_id: &'a str,
    /// Root ML-DSA-87 signing private key (derives deterministic local IDs, folder IDs, v1 Contacts slot).
    pub signing_private_key: &'a [u8],
    /// Optional epoch-1 user encryption secret key (preferred v2 Contacts slot when present).
    pub epoch1_user_encryption_secret_key: Option<&'a [u8]>,
    /// Optional explicit `YYYY-MM-DD` anchor date for relative calendar events (defaults to `ClockPort`).
    pub reference_date: Option<&'a str>,
    /// When `true`, also applies folder note, file, and calendar collaborative additions locally.
    pub apply_member_additions: bool,
    /// Optional canonical self-contact local ID (`self_contact_v1_<signing_fingerprint>`) for `spec.owner`.
    pub owner_self_contact_local_id: Option<&'a str>,
    /// Optional base64 ML-KEM-1024 root encapsulation public key stamped on `spec.owner`.
    pub owner_encapsulation_public_key_b64: Option<&'a str>,
    /// Optional per-device runtime peer seed so local edits to synced records
    /// (`org-profile`, pre-existing self-contact, `container-metadata`) use
    /// unique per-device CRDT peer IDs.
    pub runtime_peer_seed: Option<&'a str>,
    /// Whether seeded records enqueue device-first remote sync or stay offline-only.
    pub sync_mode: LocalSeedSyncMode,
}

impl std::fmt::Debug for SeedContinuityLocalInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedContinuityLocalInput")
            .field("organization_id", &self.organization_id)
            .field("root_id", &self.root_id)
            .field("writer_user_id", &self.writer_user_id)
            .field("reference_date", &self.reference_date)
            .field("apply_member_additions", &self.apply_member_additions)
            .field("sync_mode", &self.sync_mode)
            .finish_non_exhaustive()
    }
}

/// Summary returned by [`seed_continuity_local`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SeedContinuityLocalReport {
    /// Verified `datasetSha256` from the Continuity manifest.
    pub dataset_sha256: String,
    /// Resolved Contacts system container ID.
    pub contacts_container_id: String,
    /// Newly created top-level and folder documents.
    pub documents_created: usize,
    /// Documents skipped because a non-purged local document already existed.
    pub documents_skipped_existing: usize,
    /// Documents skipped because they were permanently purged (`remotely_purged`).
    pub documents_skipped_purged: usize,
    /// Newly created folders.
    pub folders_created: usize,
    /// Existing folders reused in place.
    pub folders_existing: usize,
    /// Moved folders left untouched.
    pub folders_left: usize,
    /// Total attachment blobs written into `BlobStorePort`.
    pub attachments_written: usize,
    /// Collaborative note additions applied.
    pub note_additions_applied: usize,
    /// Collaborative file additions applied.
    pub file_additions_applied: usize,
}

/// Seeds the Continuity dataset locally into SQLite + [`BlobStorePort`] using
/// deterministic IDs, full Loro CRDT snapshots across all document kinds,
/// materialized search/calendar/contact projections, and idempotent re-run skips.
///
/// Offline demo seeding and online API seeding
/// ([`seed_continuity_online`]) must use separate SQLite databases.
///
/// # Errors
/// Returns [`SeedError`] on asset validation, CRDT, projection, or storage failure.
pub fn seed_continuity_local<S, B, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    clock: &K,
    asset_source: &mut A,
    input: &SeedContinuityLocalInput<'_>,
) -> Result<SeedContinuityLocalReport, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    if input.sync_mode == LocalSeedSyncMode::OfflineOnly {
        reject_offline_only_on_synced_workspace(storage, input.organization_id, input.root_id)?;
    }
    let assets = load_continuity_assets(asset_source)?;
    let now_ms = clock.now_ms();
    let timestamp_iso = format_utc_iso_timestamp(now_ms);
    let reference_date = match input.reference_date {
        Some(d) => d.to_owned(),
        None => format_utc_iso_date(now_ms),
    };

    let contacts_container_id = ensure_contacts_container_local(storage, input, &timestamp_iso)?;

    let mut report = SeedContinuityLocalReport {
        dataset_sha256: assets.dataset_sha256.clone(),
        contacts_container_id: contacts_container_id.clone(),
        ..SeedContinuityLocalReport::default()
    };

    if let Some(ref org_name) = assets.spec.organization_name {
        ensure_local_org_profile_name(
            storage,
            input.organization_id,
            input.writer_user_id,
            input.signing_private_key,
            input.runtime_peer_seed,
            org_name,
            &timestamp_iso,
        )?;
    }

    let owner_contact_id = assets.spec.owner.as_ref().map(|o| o.id.as_str());
    let resolve_assignee =
        |cid: &str| (owner_contact_id == Some(cid)).then(|| input.writer_user_id.to_owned());
    let mut doc_refs_by_symbolic_id: StringMap<String> = StringMap::new();
    seed_root_and_owner_docs_local(
        storage,
        blob_store,
        asset_source,
        &assets,
        &contacts_container_id,
        &reference_date,
        &resolve_assignee,
        &mut doc_refs_by_symbolic_id,
        input,
        &timestamp_iso,
        &mut report,
    )?;

    let folders = continuity_folders(&assets.spec, &reference_date)?;
    let folder_report = create_seeded_containers_local_with_sync_mode(
        storage,
        &folders,
        &LocalSeedContainersContext {
            organization_id: input.organization_id,
            root_id: input.root_id,
            signing_private_key: input.signing_private_key,
            writer_user_id: input.writer_user_id,
            runtime_peer_seed: input.runtime_peer_seed,
        },
        input.sync_mode,
        &timestamp_iso,
    )?;
    report.folders_created = folder_report.created;
    report.folders_existing = folder_report.existing;
    report.folders_left = folder_report.left;

    seed_folder_contents_local(
        storage,
        blob_store,
        asset_source,
        &assets,
        &folders,
        "",
        &folder_report.folder_ids_by_path,
        &reference_date,
        &resolve_assignee,
        &mut doc_refs_by_symbolic_id,
        input,
        &timestamp_iso,
        &mut report,
    )?;
    seed_trash_docs_local(
        storage,
        blob_store,
        asset_source,
        &assets,
        &reference_date,
        &resolve_assignee,
        input,
        &timestamp_iso,
        &mut report,
    )?;
    apply_local_folder_links_and_primary_docs(
        storage,
        &folders,
        "",
        &folder_report.folder_ids_by_path,
        &doc_refs_by_symbolic_id,
        input.signing_private_key,
        input.writer_user_id,
        input.runtime_peer_seed,
        input.sync_mode,
        &timestamp_iso,
    )?;

    Ok(report)
}

#[allow(clippy::too_many_arguments)]
fn seed_root_and_owner_docs_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    contacts_container_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    doc_refs_by_symbolic_id: &mut StringMap<String>,
    input: &SeedContinuityLocalInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityLocalReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    seed_owner_self_contact_local(
        storage,
        blob_store,
        asset_source,
        assets,
        contacts_container_id,
        reference_date,
        resolve_assignee,
        doc_refs_by_symbolic_id,
        input,
        timestamp_iso,
        report,
    )?;

    for doc_spec in continuity_documents(&assets.spec)? {
        let container_id = if doc_spec.kind == "contact" {
            contacts_container_id
        } else {
            input.root_id
        };
        if let Some((local_id, doc_id)) = seed_one_document_local(
            storage,
            blob_store,
            asset_source,
            assets,
            &doc_spec,
            None,
            container_id,
            reference_date,
            resolve_assignee,
            input,
            timestamp_iso,
            report,
        )? && let Some(ref sym_id) = doc_spec.id
        {
            doc_refs_by_symbolic_id
                .insert(sym_id.clone(), encode_seeded_doc_ref(&local_id, &doc_id));
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn seed_trash_docs_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    input: &SeedContinuityLocalInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityLocalReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let trash_docs = trash_seed_documents(&assets.spec)?;
    if trash_docs.is_empty() {
        return Ok(());
    }
    let trash_container_id = ensure_trash_container_local(
        storage,
        input.organization_id,
        input.root_id,
        input.signing_private_key,
        input.writer_user_id,
        input.runtime_peer_seed,
        input.sync_mode,
        timestamp_iso,
    )?;
    for doc_spec in &trash_docs {
        let _ = seed_one_document_local(
            storage,
            blob_store,
            asset_source,
            assets,
            doc_spec,
            None,
            &trash_container_id,
            reference_date,
            resolve_assignee,
            input,
            timestamp_iso,
            report,
        )?;
    }
    Ok(())
}

/// Finds an existing Contacts system container under `root_id`, checking
/// legacy v1 first and then current v2 (`allUserSystemContainerSlots` parity).
pub(super) fn find_existing_contacts_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    v1_slot: &str,
    v2_slot: Option<&str>,
) -> Result<Option<String>, SeedError> {
    let children = list_child_containers(storage, root_id)?;
    Ok(
        crate::sync::adopt_decisions::select_contacts_existing_container(
            &children, v1_slot, v2_slot,
        ),
    )
}
