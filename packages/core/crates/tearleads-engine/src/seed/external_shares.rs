//! Online provisioning of inbound peer-organization folders (`spec.external_shares`),
//! creating each shared folder with optional icon, seeding its notes/files/calendars,
//! and granting direct user access (`read` or `write`) to the primary owner.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;

use crate::blobs::BlobStorePort;
use crate::sync::mutations::{SyncLanePorts, UserEncryptionTarget};

use super::SeedError;
use super::calendar_resolve::resolve_seed_calendar_document;
use super::container_metadata::{
    ContainerDisplayTarget, NamedContainerOutcome, NamedContainerTarget,
    create_or_fetch_named_container, ensure_container_metadata_committed, unique_child_folder_name,
};
use super::deterministic::{derive_stable_document_id, seed_folder_id, seed_local_id};
use super::documents::{resolve_seed_document_for_account, seed_file_document, seed_note_document};
use super::held_containers::current_container_projection;
use super::roster_commit::share_container_user_with_recovery;
use super::runner_online::{
    OnlineDocExec, OnlineSeedCtx, SeedContinuityOnlineInput, SeedContinuityOnlineReport,
};
use super::runner_online_docs::seed_one_document_online;
use super::spec::{LoadedContinuityAssets, SeedAssetSource, SeedExternalShare};

/// Summary returned by [`seed_external_share_folders_online`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ExternalShareSeedReport {
    /// Folders created or reused under the peer's personal root.
    pub folders_seeded: usize,
    /// Newly created folders under the peer's personal root (excludes reused).
    pub folders_created: usize,
    /// Documents created or reused inside those shared folders.
    pub documents_seeded: usize,
    /// New direct user grants created via `share_container`.
    pub grants_created: usize,
}

struct PeerFolderTarget<'a> {
    share_index: usize,
    folder_index: usize,
    container_id: &'a str,
}

/// Target external-share specification, loaded assets, and recipient for
/// [`seed_external_share_folders_online`].
#[derive(Debug, Clone, Copy)]
pub struct ExternalShareOnlineTarget<'a> {
    /// Zero-based index of `share` within `spec.external_shares`.
    pub share_index: usize,
    /// Loaded and verified Continuity assets bundle.
    pub assets: &'a LoadedContinuityAssets,
    /// Peer-organization external share entry to provision.
    pub share: &'a SeedExternalShare,
    /// Primary owner encryption target receiving direct folder grants.
    pub recipient: &'a UserEncryptionTarget,
    /// Explicit `YYYY-MM-DD` anchor date for relative calendar events.
    pub reference_date: &'a str,
}

/// Seeds all folders, documents, and direct user grants declared in
/// `target.share` inside the peer owner's authenticated personal organization.
///
/// # Errors
/// Returns [`SeedError`] on container creation, document upload, or share error.
pub fn seed_external_share_folders_online<S, B, H, C, R, K, A>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    blob_store: &mut B,
    asset_source: &mut A,
    target: &ExternalShareOnlineTarget<'_>,
    input: &mut SeedContinuityOnlineInput<'_>,
) -> Result<ExternalShareSeedReport, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let timestamp_iso = input.mutation_ctx.now_iso.to_owned();
    input
        .container_projections
        .entry(input.root_id.to_owned())
        .or_insert_with(|| input.root_projection.clone());

    let mut report = ExternalShareSeedReport::default();
    let mut doc_report = SeedContinuityOnlineReport::default();
    let mut ctx = OnlineSeedCtx {
        exec: OnlineDocExec {
            lane: lane.reborrow(),
            blob_store,
            input,
            timestamp_iso: &timestamp_iso,
            warmed_signers: None,
        },
        asset_source,
        assets: target.assets,
    };

    for (folder_idx, share_folder) in target.share.folders.iter().enumerate() {
        let folder_id = seed_folder_id(
            ctx.exec.input.signing_private_key,
            ctx.exec.input.root_id,
            &share_folder.name,
        )?;
        let Some((created, mut folder_proj)) = ensure_peer_folder(
            &mut ctx.exec.lane,
            &folder_id,
            ContainerDisplayTarget {
                display_name: &share_folder.name,
                icon: share_folder.icon.as_deref(),
            },
            ctx.exec.input,
            &mut ctx.exec.warmed_signers,
        )?
        else {
            continue;
        };
        report.folders_seeded += 1;
        if created {
            report.folders_created += 1;
        }
        report.documents_seeded += seed_peer_folder_documents(
            &mut ctx,
            share_folder,
            &PeerFolderTarget {
                share_index: target.share_index,
                folder_index: folder_idx,
                container_id: &folder_id,
            },
            target.reference_date,
            &mut doc_report,
        )?;
        if share_container_user_with_recovery(
            &mut ctx.exec.lane,
            &folder_id,
            &mut folder_proj,
            target.recipient,
            share_folder.access,
            &ctx.exec.input.mutation_ctx,
            &mut ctx.exec.input.known_keks,
        )? {
            report.grants_created += 1;
        }
    }

    Ok(report)
}

fn seed_peer_folder_documents<S, B, H, C, R, K, A>(
    ctx: &mut OnlineSeedCtx<'_, '_, '_, S, B, H, C, R, K, A>,
    share_folder: &super::spec::SeedExternalShareFolder,
    target: &PeerFolderTarget<'_>,
    reference_date: &str,
    doc_report: &mut SeedContinuityOnlineReport,
) -> Result<usize, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let no_assignee = |_: &str| -> Option<String> { None };
    let prefix = format!(
        "external-share/{}/folder/{}",
        target.share_index, target.folder_index
    );
    let mut docs = Vec::with_capacity(
        share_folder.notes.len() + share_folder.files.len() + share_folder.calendars.len(),
    );
    for (idx, note) in share_folder.notes.iter().enumerate() {
        docs.push(seed_note_document(note, &format!("{prefix}/note/{idx}")));
    }
    for (idx, file) in share_folder.files.iter().enumerate() {
        docs.push(seed_file_document(file, &format!("{prefix}/file/{idx}"))?);
    }
    for (idx, cal) in share_folder.calendars.iter().enumerate() {
        docs.push(resolve_seed_calendar_document(
            cal,
            &format!("{prefix}/calendar/{idx}"),
            reference_date,
        )?);
    }
    for doc_spec in &docs {
        let local_id = seed_local_id(
            ctx.exec.input.signing_private_key,
            ctx.exec.input.root_id,
            &ctx.assets.dataset_sha256,
            &doc_spec.key,
        )?;
        let doc_id = derive_stable_document_id(&local_id);
        let resolved =
            resolve_seed_document_for_account(doc_spec, &doc_id, reference_date, &no_assignee)?;
        seed_one_document_online(ctx, &local_id, &resolved, target.container_id, doc_report)?;
    }
    Ok(docs.len())
}

fn ensure_peer_folder<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    folder_id: &str,
    display: ContainerDisplayTarget<'_>,
    input: &mut SeedContinuityOnlineInput<'_>,
    warmed_signers: &mut Option<crate::sync::WriterKeyMap>,
) -> Result<Option<(bool, Value)>, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    if let Some(existing) = get_container(lane.storage, folder_id)? {
        if existing.parent_id.as_deref() != Some(input.root_id) {
            return Ok(None);
        }
        let proj = current_container_projection(
            lane.storage,
            lane.client,
            lane.held_citations,
            &mut input.container_projections,
            folder_id,
            &input.mutation_ctx,
            warmed_signers,
        )?;
        let display_name = existing
            .display_name
            .unwrap_or_else(|| display.display_name.to_owned());
        ensure_container_metadata_committed(
            lane,
            folder_id,
            proj.as_value(),
            ContainerDisplayTarget {
                display_name: &display_name,
                icon: display.icon,
            },
            &input.mutation_ctx,
            &mut input.known_keks,
        )?;
        return Ok(Some((false, proj.into_value())));
    }
    let mut root_proj = input.latest_root_projection().clone();
    let display_name = unique_child_folder_name(lane.storage, input.root_id, display.display_name)?;
    let outcome = create_or_fetch_named_container(
        lane,
        &mut root_proj,
        &NamedContainerTarget {
            container_id: folder_id,
            system_slot: None,
            display: ContainerDisplayTarget {
                display_name: &display_name,
                icon: display.icon,
            },
        },
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;
    input.record_container_projection(input.root_id, root_proj);
    let (created, proj) = match outcome {
        NamedContainerOutcome::Created(p) => (true, p),
        NamedContainerOutcome::ExistingInPlace(p) => (false, p),
        NamedContainerOutcome::MovedElsewhere(_) => return Ok(None),
    };
    input
        .container_projections
        .insert(folder_id.to_owned(), proj.clone());
    Ok(Some((created, proj)))
}
