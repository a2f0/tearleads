//! Local/demo Continuity document and folder content seeding helpers.

use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;

use crate::blobs::BlobStorePort;

use super::SeedError;
use super::deterministic::{derive_stable_document_id, seed_local_id};
use super::document_builder::{
    LocalSeedDocumentOutcome, LocalSeedDocumentParams, SeedDocumentBuildInput,
    create_seeded_document_local,
};
use super::documents::{
    ContinuityFolder, ContinuityFolderCalendar, SeedDocument, continuity_seed_tag,
    prepare_continuity_attachments, resolve_seed_document_for_account, with_continuity_avatar,
};
use super::runner::{LocalSeedSyncMode, SeedContinuityLocalInput, SeedContinuityLocalReport};
use super::runner_local_additions::{apply_local_file_additions, apply_local_note_additions};
use super::runner_local_links::SeededDocRef;
use super::spec::{LoadedContinuityAssets, SeedAssetSource};

#[allow(clippy::too_many_arguments)]
pub(super) fn seed_one_document_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    doc_spec: &SeedDocument,
    local_id_override: Option<&str>,
    container_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    input: &SeedContinuityLocalInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityLocalReport,
) -> Result<Option<(String, String)>, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let local_id = match local_id_override {
        Some(explicit) => explicit.to_owned(),
        None => seed_local_id(
            input.signing_private_key,
            input.root_id,
            &assets.dataset_sha256,
            &doc_spec.key,
        )?,
    };
    let document_id = derive_stable_document_id(&local_id);
    let resolved_doc = resolve_seed_document_for_account(
        doc_spec,
        &document_id,
        reference_date,
        resolve_assignee,
    )?;
    let prepared = prepare_continuity_attachments(
        &local_id,
        &resolved_doc,
        &assets.manifest_entries,
        asset_source,
    )?;
    let doc_with_avatar = with_continuity_avatar(&resolved_doc, &prepared);
    let seed_tag = continuity_seed_tag(&doc_with_avatar, &prepared);

    let stored_document_id =
        (input.sync_mode == LocalSeedSyncMode::OfflineOnly).then_some(document_id.as_str());
    let outcome = create_seeded_document_local(
        storage,
        blob_store,
        &LocalSeedDocumentParams {
            local_id: &local_id,
            document_id: stored_document_id,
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
            runtime_peer_seed: input.runtime_peer_seed,
            strict_validation: true,
        },
    )?;
    match outcome {
        LocalSeedDocumentOutcome::Created {
            local_id: actual_local_id,
            attachments_written,
            ..
        } => {
            report.documents_created += 1;
            report.attachments_written += attachments_written;
            Ok(Some((actual_local_id, document_id)))
        }
        LocalSeedDocumentOutcome::SkippedExisting {
            local_id: actual_local_id,
            ..
        } => {
            report.documents_skipped_existing += 1;
            Ok(Some((actual_local_id, document_id)))
        }
        LocalSeedDocumentOutcome::SkippedPurged { .. } => {
            report.documents_skipped_purged += 1;
            Ok(None)
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn seed_folder_contents_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    folders: &[ContinuityFolder],
    prefix: &str,
    folder_ids_by_path: &StringMap<String>,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    doc_refs_by_symbolic_id: &mut StringMap<SeededDocRef>,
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
        seed_one_folder_docs_local(
            storage,
            blob_store,
            asset_source,
            assets,
            folder,
            folder_id,
            reference_date,
            resolve_assignee,
            doc_refs_by_symbolic_id,
            input,
            timestamp_iso,
            report,
        )?;
        seed_folder_contents_local(
            storage,
            blob_store,
            asset_source,
            assets,
            &folder.folders,
            &format!("{path_key}/"),
            folder_ids_by_path,
            reference_date,
            resolve_assignee,
            doc_refs_by_symbolic_id,
            input,
            timestamp_iso,
            report,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn seed_one_folder_docs_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    folder: &ContinuityFolder,
    folder_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    doc_refs_by_symbolic_id: &mut StringMap<SeededDocRef>,
    input: &SeedContinuityLocalInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityLocalReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    for note in &folder.notes {
        if let Some((local_id, doc_id)) = seed_one_document_local(
            storage,
            blob_store,
            asset_source,
            assets,
            &note.document,
            None,
            folder_id,
            reference_date,
            resolve_assignee,
            input,
            timestamp_iso,
            report,
        )? {
            record_seeded_doc_ref(
                doc_refs_by_symbolic_id,
                note.document.id.as_deref(),
                &local_id,
                &doc_id,
            );
            if input.apply_member_additions && !note.additions.is_empty() {
                report.note_additions_applied += apply_local_note_additions(
                    storage,
                    &local_id,
                    folder_id,
                    input.organization_id,
                    &note.additions,
                    input.signing_private_key,
                    input.runtime_peer_seed,
                    input.sync_mode,
                    timestamp_iso,
                )?;
            }
        }
    }
    for file in &folder.files {
        if let Some((local_id, doc_id)) = seed_one_document_local(
            storage,
            blob_store,
            asset_source,
            assets,
            &file.document,
            None,
            folder_id,
            reference_date,
            resolve_assignee,
            input,
            timestamp_iso,
            report,
        )? {
            record_seeded_doc_ref(
                doc_refs_by_symbolic_id,
                file.document.id.as_deref(),
                &local_id,
                &doc_id,
            );
            if input.apply_member_additions && !file.additions.is_empty() {
                let rel_keys: Vec<String> = if file.document.kind == "todo_list" {
                    vec!["dueDate".to_owned()]
                } else {
                    Vec::new()
                };
                report.file_additions_applied += apply_local_file_additions(
                    storage,
                    &local_id,
                    &doc_id,
                    &file.document.kind,
                    folder_id,
                    input.organization_id,
                    &file.additions,
                    &rel_keys,
                    reference_date,
                    resolve_assignee,
                    input.signing_private_key,
                    input.writer_user_id,
                    input.runtime_peer_seed,
                    input.sync_mode,
                    timestamp_iso,
                )?;
            }
        }
    }
    for cal in &folder.calendars {
        seed_one_folder_calendar_local(
            storage,
            blob_store,
            asset_source,
            assets,
            cal,
            folder_id,
            reference_date,
            resolve_assignee,
            input,
            timestamp_iso,
            report,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn seed_one_folder_calendar_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    cal: &ContinuityFolderCalendar,
    folder_id: &str,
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
    if let Some((local_id, doc_id)) = seed_one_document_local(
        storage,
        blob_store,
        asset_source,
        assets,
        &cal.document,
        None,
        folder_id,
        reference_date,
        resolve_assignee,
        input,
        timestamp_iso,
        report,
    )? && input.apply_member_additions
        && !cal.additions.is_empty()
    {
        let rel_keys = cal
            .document
            .relative_dates
            .as_ref()
            .map_or(&[][..], |r| r.row_keys.as_slice());
        report.file_additions_applied += apply_local_file_additions(
            storage,
            &local_id,
            &doc_id,
            "calendar",
            folder_id,
            input.organization_id,
            &cal.additions,
            rel_keys,
            reference_date,
            resolve_assignee,
            input.signing_private_key,
            input.writer_user_id,
            input.runtime_peer_seed,
            input.sync_mode,
            timestamp_iso,
        )?;
    }
    Ok(())
}

fn record_seeded_doc_ref(
    doc_refs_by_symbolic_id: &mut StringMap<SeededDocRef>,
    symbolic_id: Option<&str>,
    local_id: &str,
    expected_document_id: &str,
) {
    if let Some(sym_id) = symbolic_id {
        doc_refs_by_symbolic_id.insert(
            sym_id.to_owned(),
            SeededDocRef {
                local_id: local_id.to_owned(),
                expected_document_id: expected_document_id.to_owned(),
            },
        );
    }
}
