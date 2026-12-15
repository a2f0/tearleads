//! Continuity seeding orchestrators for both local/demo offline seeding and
//! online API seeding over `StoragePort` + `BlobStorePort` + `HttpPort` +
//! `BulkCryptoPort` + `RngPort` + `ClockPort` + `SeedAssetSource`, plus
//! founding-seed verification (`foundingSeed.ts`).

use std::collections::BTreeMap;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, list_child_containers, upsert_container,
};

use crate::admin::http::AdminHttpClient;
use crate::blobs::BlobStorePort;
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::calendar_resolve::{format_utc_iso_date, format_utc_iso_timestamp};
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, derive_contacts_system_slot_v1,
    derive_contacts_system_slot_v2, derive_stable_document_id, seed_local_id,
    seed_system_container_id,
};
use super::document_builder::{
    LocalSeedDocumentOutcome, LocalSeedDocumentParams, SeedDocumentBuildInput,
    create_seeded_containers_local, create_seeded_document_local,
};
use super::documents::{
    ContinuityFolder, SeedDocument, continuity_documents, continuity_folders, continuity_seed_tag,
    prepare_continuity_attachments, with_continuity_avatar,
};
pub use super::documents_prepare::founding_seed_matches;
use super::roster::{MemberRegistrar, RosterProvisioningContext};
use super::runner_local_additions::{apply_local_file_additions, apply_local_note_additions};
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
    /// When `true`, also applies folder note and file collaborative additions locally.
    pub apply_member_additions: bool,
}

impl std::fmt::Debug for SeedContinuityLocalInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedContinuityLocalInput")
            .field("organization_id", &self.organization_id)
            .field("root_id", &self.root_id)
            .field("writer_user_id", &self.writer_user_id)
            .field("reference_date", &self.reference_date)
            .field("apply_member_additions", &self.apply_member_additions)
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
    let assets = load_continuity_assets(asset_source)?;
    let now_ms = clock.now_ms();
    let timestamp_iso = format_utc_iso_timestamp(now_ms);
    let reference_date = match input.reference_date {
        Some(d) => d.to_owned(),
        None => format_utc_iso_date(now_ms),
    };

    let contacts_container_id = ensure_contacts_container_local(
        storage,
        input.organization_id,
        input.root_id,
        input.signing_private_key,
        input.epoch1_user_encryption_secret_key,
        &timestamp_iso,
    )?;

    let mut report = SeedContinuityLocalReport {
        dataset_sha256: assets.dataset_sha256.clone(),
        contacts_container_id: contacts_container_id.clone(),
        ..SeedContinuityLocalReport::default()
    };

    for doc_spec in continuity_documents(&assets.spec)? {
        let container_id = if doc_spec.kind == "contact" {
            contacts_container_id.as_str()
        } else {
            input.root_id
        };
        let _ = seed_one_document_local(
            storage,
            blob_store,
            asset_source,
            &assets,
            &doc_spec,
            container_id,
            input,
            &timestamp_iso,
            &mut report,
        )?;
    }

    let folders = continuity_folders(&assets.spec, &reference_date)?;
    let folder_report = create_seeded_containers_local(
        storage,
        input.organization_id,
        input.root_id,
        input.signing_private_key,
        &folders,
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
        input,
        &timestamp_iso,
        &mut report,
    )?;

    Ok(report)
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
    Ok(children
        .iter()
        .find(|c| c.system_slot.as_deref() == Some(v1_slot))
        .or_else(|| {
            v2_slot.and_then(|s2| {
                children
                    .iter()
                    .find(|c| c.system_slot.as_deref() == Some(s2))
            })
        })
        .map(|c| c.id.clone()))
}

/// Resolves the active Contacts system slot for local/offline seeding
/// (preferring v2 when available, falling back to v1 when unauthenticated) and
/// returns `(existing_container_id, active_slot)`.
fn resolve_local_contacts_slots_and_existing<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    signing_private_key: &[u8],
    epoch1_user_encryption_secret_key: Option<&[u8]>,
) -> Result<(Option<String>, String), SeedError> {
    let v1_slot = derive_contacts_system_slot_v1(signing_private_key)?;
    let v2_slot = match epoch1_user_encryption_secret_key.filter(|k| !k.is_empty()) {
        Some(k) => Some(derive_contacts_system_slot_v2(k)?),
        None => None,
    };
    let existing =
        find_existing_contacts_container(storage, root_id, &v1_slot, v2_slot.as_deref())?;
    let active_slot = v2_slot.unwrap_or(v1_slot);
    Ok((existing, active_slot))
}

fn ensure_contacts_container_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    root_id: &str,
    signing_private_key: &[u8],
    epoch1_user_encryption_secret_key: Option<&[u8]>,
    timestamp_iso: &str,
) -> Result<String, SeedError> {
    let (existing, active_slot) = resolve_local_contacts_slots_and_existing(
        storage,
        root_id,
        signing_private_key,
        epoch1_user_encryption_secret_key,
    )?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let container_id = seed_system_container_id(signing_private_key, root_id, "contacts")?;
    upsert_container(
        storage,
        &ContainerRecord {
            id: container_id.clone(),
            organization_id: organization_id.to_owned(),
            parent_id: Some(root_id.to_owned()),
            system_slot: Some(active_slot),
            metadata_document_id: None,
            effective_access_level: "admin".to_owned(),
            display_name: Some(CONTACTS_CONTAINER_NAME.to_owned()),
            icon: Some(CONTACTS_CONTAINER_ICON.to_owned()),
            root_lane_member: false,
            local_created_at: timestamp_iso.to_owned(),
            local_updated_at: timestamp_iso.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    Ok(container_id)
}

#[allow(clippy::too_many_arguments)]
fn seed_one_document_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    doc_spec: &SeedDocument,
    container_id: &str,
    input: &SeedContinuityLocalInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityLocalReport,
) -> Result<Option<String>, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let local_id = seed_local_id(
        input.signing_private_key,
        input.root_id,
        &assets.dataset_sha256,
        &doc_spec.key,
    )?;
    let document_id = derive_stable_document_id(&local_id);
    let prepared = prepare_continuity_attachments(
        &local_id,
        doc_spec,
        &assets.manifest_entries,
        asset_source,
    )?;
    let doc_with_avatar = with_continuity_avatar(doc_spec, &prepared);
    let seed_tag = continuity_seed_tag(&doc_with_avatar, &prepared);

    let outcome = create_seeded_document_local(
        storage,
        blob_store,
        &LocalSeedDocumentParams {
            local_id: &local_id,
            document_id: Some(&document_id),
            container_id,
            organization_id: input.organization_id,
            timestamp_iso,
        },
        &SeedDocumentBuildInput {
            local_id: &local_id,
            document: &doc_with_avatar,
            attachments: &prepared,
            seed_tag: Some(&seed_tag),
            signing_private_key: input.signing_private_key,
            writer_user_id: input.writer_user_id,
            timestamp_iso,
            strict_validation: true,
        },
    )?;
    match outcome {
        LocalSeedDocumentOutcome::Created {
            attachments_written,
            ..
        } => {
            report.documents_created += 1;
            report.attachments_written += attachments_written;
            Ok(Some(local_id))
        }
        LocalSeedDocumentOutcome::SkippedExisting { .. } => {
            report.documents_skipped_existing += 1;
            Ok(Some(local_id))
        }
        LocalSeedDocumentOutcome::SkippedPurged { .. } => {
            report.documents_skipped_purged += 1;
            Ok(None)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn seed_folder_contents_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    folders: &[ContinuityFolder],
    prefix: &str,
    folder_ids_by_path: &BTreeMap<String, String>,
    input: &SeedContinuityLocalInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityLocalReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    for (idx, folder) in folders.iter().enumerate() {
        let path_key = format!("{prefix}folder/{idx}");
        let Some(folder_id) = folder_ids_by_path.get(&path_key) else {
            continue;
        };
        for note in &folder.notes {
            let local_id_opt = seed_one_document_local(
                storage,
                blob_store,
                asset_source,
                assets,
                &note.document,
                folder_id,
                input,
                timestamp_iso,
                report,
            )?;
            if input.apply_member_additions
                && !note.additions.is_empty()
                && let Some(local_id) = local_id_opt
            {
                report.note_additions_applied += apply_local_note_additions(
                    storage,
                    &local_id,
                    folder_id,
                    input.organization_id,
                    &note.additions,
                    timestamp_iso,
                )?;
            }
        }
        for file in &folder.files {
            let local_id_opt = seed_one_document_local(
                storage,
                blob_store,
                asset_source,
                assets,
                &file.document,
                folder_id,
                input,
                timestamp_iso,
                report,
            )?;
            if input.apply_member_additions
                && !file.additions.is_empty()
                && let Some(local_id) = local_id_opt
            {
                report.file_additions_applied += apply_local_file_additions(
                    storage,
                    &local_id,
                    folder_id,
                    input.organization_id,
                    &file.additions,
                    input.signing_private_key,
                    input.writer_user_id,
                    timestamp_iso,
                )?;
            }
        }
        for cal in &folder.calendars {
            let _ = seed_one_document_local(
                storage,
                blob_store,
                asset_source,
                assets,
                cal,
                folder_id,
                input,
                timestamp_iso,
                report,
            )?;
        }
        seed_folder_contents_local(
            storage,
            blob_store,
            asset_source,
            assets,
            &folder.folders,
            &format!("{path_key}/"),
            folder_ids_by_path,
            input,
            timestamp_iso,
            report,
        )?;
    }
    Ok(())
}
