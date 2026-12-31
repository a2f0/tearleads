//! Online provisioning of inbound peer-organization folders (`spec.external_shares`),
//! creating each shared folder with optional icon, seeding its notes/files/calendars,
//! and granting direct user access (`read` or `write`) to the primary owner.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;

use crate::blobs::BlobStorePort;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerShareRecipient, UserEncryptionTarget, share_container};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::calendar_resolve::resolve_seed_calendar_document;
use super::container_metadata::{
    ContainerDisplayTarget, NamedContainerOutcome, NamedContainerTarget,
    create_or_fetch_named_container, ensure_container_metadata_committed, unique_child_folder_name,
};
use super::deterministic::{derive_stable_document_id, seed_folder_id, seed_local_id};
use super::documents::{resolve_seed_document_for_account, seed_file_document, seed_note_document};
use super::held_containers::current_container_projection;
use super::runner_online::{SeedContinuityOnlineInput, SeedContinuityOnlineReport};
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

fn access_level_rank(level: &str) -> u8 {
    match level {
        "read" => 1,
        "write" => 2,
        "admin" => 3,
        _ => 0,
    }
}

fn projection_already_grants_user(projection: &Value, user_id: &str, access_level: &str) -> bool {
    let required = access_level_rank(access_level);
    required > 0
        && projection
            .get("path")
            .and_then(Value::as_array)
            .and_then(|arr| arr.last())
            .and_then(|leaf| leaf.get("state"))
            .and_then(|state| state.get("directGrants"))
            .and_then(Value::as_array)
            .is_some_and(|grants| {
                grants.iter().any(|grant| {
                    grant.get("subjectType").and_then(Value::as_str) == Some("user")
                        && grant.get("subjectId").and_then(Value::as_str) == Some(user_id)
                        && grant
                            .get("accessLevel")
                            .and_then(Value::as_str)
                            .is_some_and(|lvl| access_level_rank(lvl) >= required)
                })
            })
}

/// Seeds all folders, documents, and direct user grants declared in `share`
/// inside the peer owner's authenticated personal organization.
///
/// # Errors
/// Returns [`SeedError`] on container creation, document upload, or share error.
#[allow(clippy::too_many_arguments)]
pub fn seed_external_share_folders_online<S, B, H, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    share: &SeedExternalShare,
    share_index: usize,
    recipient: &UserEncryptionTarget,
    reference_date: &str,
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

    for (folder_idx, share_folder) in share.folders.iter().enumerate() {
        let folder_id =
            seed_folder_id(input.signing_private_key, input.root_id, &share_folder.name)?;
        let Some((created, folder_proj)) = ensure_peer_folder(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            &folder_id,
            &share_folder.name,
            share_folder.icon.as_deref(),
            input,
        )?
        else {
            continue;
        };
        report.folders_seeded += 1;
        if created {
            report.folders_created += 1;
        }
        report.documents_seeded += seed_peer_folder_documents(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            asset_source,
            held_citations,
            assets,
            share_folder,
            share_index,
            folder_idx,
            &folder_id,
            reference_date,
            &timestamp_iso,
            input,
            &mut doc_report,
        )?;
        if !projection_already_grants_user(
            &folder_proj,
            &recipient.user_id,
            share_folder.access.as_str(),
        ) {
            let mut lane = crate::sync::mutations::SyncLanePorts::new(
                storage,
                sync_client,
                crypto,
                rng,
                held_citations,
            );
            let _ = share_container(
                &mut lane,
                &folder_id,
                folder_proj,
                &ContainerShareRecipient::User {
                    target: recipient,
                    access_level: share_folder.access.as_str(),
                },
                None,
                &input.mutation_ctx,
                &mut input.known_keks,
            )?;
            report.grants_created += 1;
        }
    }

    Ok(report)
}

#[allow(clippy::too_many_arguments)]
fn seed_peer_folder_documents<S, B, H, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    share_folder: &super::spec::SeedExternalShareFolder,
    share_index: usize,
    folder_idx: usize,
    folder_id: &str,
    reference_date: &str,
    timestamp_iso: &str,
    input: &mut SeedContinuityOnlineInput<'_>,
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
    let prefix = format!("external-share/{share_index}/folder/{folder_idx}");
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
            input.signing_private_key,
            input.root_id,
            &assets.dataset_sha256,
            &doc_spec.key,
        )?;
        let doc_id = derive_stable_document_id(&local_id);
        let resolved =
            resolve_seed_document_for_account(doc_spec, &doc_id, reference_date, &no_assignee)?;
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
            &resolved,
            folder_id,
            input,
            timestamp_iso,
            doc_report,
        )?;
    }
    Ok(docs.len())
}

#[allow(clippy::too_many_arguments)]
fn ensure_peer_folder<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    folder_id: &str,
    folder_name: &str,
    folder_icon: Option<&str>,
    input: &mut SeedContinuityOnlineInput<'_>,
) -> Result<Option<(bool, Value)>, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut lane = SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations);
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
        )?;
        let display_name = existing
            .display_name
            .unwrap_or_else(|| folder_name.to_owned());
        ensure_container_metadata_committed(
            &mut lane,
            folder_id,
            proj.as_value(),
            ContainerDisplayTarget {
                display_name: &display_name,
                icon: folder_icon,
            },
            &input.mutation_ctx,
            &mut input.known_keks,
        )?;
        return Ok(Some((false, proj.into_value())));
    }
    let display_name = unique_child_folder_name(lane.storage, input.root_id, folder_name)?;
    let (created, proj) = match create_or_fetch_named_container(
        &mut lane,
        input.root_projection.clone(),
        &NamedContainerTarget {
            container_id: folder_id,
            system_slot: None,
            display: ContainerDisplayTarget {
                display_name: &display_name,
                icon: folder_icon,
            },
        },
        &input.mutation_ctx,
        &mut input.known_keks,
    )? {
        NamedContainerOutcome::Created(p) => (true, p),
        NamedContainerOutcome::ExistingInPlace(p) => (false, p),
        NamedContainerOutcome::MovedElsewhere(_) => return Ok(None),
    };
    input
        .container_projections
        .insert(folder_id.to_owned(), proj.clone());
    Ok(Some((created, proj)))
}
