//! Local Continuity folder, collaborative-addition, multi-folder link, and
//! `primaryDocumentId` verification helpers for [`super::verify::verify_seed_local`].

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{get_container, list_child_containers};
use tearleads_client::repos::documents::list_document_container_links;
use tearleads_core::canonical::StringMap;

use crate::blobs::BlobStorePort;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::SeedError;
use super::container_metadata::CONTAINER_METADATA_APP_KIND;
use super::deterministic::{
    derive_organization_trash_system_slot, derive_stable_document_id, seed_folder_id, seed_local_id,
};
use super::documents::{
    ContinuityFolder, ContinuityFolderFile, SeedRelativeDates, resolve_file_addition_for_account,
    resolve_seed_document_for_account,
};
use super::spec::{LoadedContinuityAssets, SeedAssetSource};
use super::verify::{
    VerifiedLocalDocRef, VerifySeedLocalInput, VerifySeedReport, verify_one_document_local,
};
use super::verify_online::{apply_expected_file_additions, apply_expected_note_additions};

pub(super) fn find_seeded_trash_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    organization_id: Option<&str>,
) -> Result<String, SeedError> {
    let children = list_child_containers(storage, root_id)?;
    if let Some(org_id) = organization_id {
        let slot = derive_organization_trash_system_slot(org_id);
        if let Some(ctr) = children
            .iter()
            .find(|c| c.system_slot.as_deref() == Some(slot.as_str()))
        {
            return Ok(ctr.id.clone());
        }
    }
    children
        .iter()
        .find(|c| c.display_name.as_deref() == Some("Trash") && c.system_slot.is_some())
        .map(|c| c.id.clone())
        .ok_or_else(|| SeedError::VerificationFailed("Missing seeded Trash folder.".to_owned()))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn verify_folders_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    folders: &[ContinuityFolder],
    parent_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    doc_refs_by_symbolic_id: &mut StringMap<VerifiedLocalDocRef>,
    input: &VerifySeedLocalInput<'_>,
    report: &mut VerifySeedReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    for folder in folders {
        let folder_id = seed_folder_id(input.signing_private_key, parent_id, &folder.name)?;
        let ctr = get_container(storage, &folder_id)?.ok_or_else(|| {
            SeedError::VerificationFailed(format!("Missing seeded folder: {}", folder.name))
        })?;
        if ctr.parent_id.as_deref() != Some(parent_id) {
            return Err(SeedError::VerificationFailed(format!(
                "Seeded folder parent mismatch: {}",
                folder.name
            )));
        }
        if folder.icon.is_some() && ctr.icon.as_deref().is_none_or(|s| s.trim().is_empty()) {
            return Err(SeedError::VerificationFailed(format!(
                "Seeded folder icon missing: {}",
                folder.name
            )));
        }
        report.folders_verified += 1;
        for note in &folder.notes {
            let expected_content = if input.expect_member_additions && !note.additions.is_empty() {
                apply_expected_note_additions(&note.document, &note.additions)
            } else {
                note.document.clone()
            };
            let doc_ref = verify_one_document_local(
                storage,
                blob_store,
                asset_source,
                assets,
                &note.document,
                &expected_content,
                None,
                &folder_id,
                reference_date,
                resolve_assignee,
                input,
                report,
            )?;
            if let Some(ref sym_id) = note.document.id {
                doc_refs_by_symbolic_id.insert(sym_id.clone(), doc_ref);
            }
        }
        for file in &folder.files {
            verify_folder_file_local(
                storage,
                blob_store,
                asset_source,
                assets,
                file,
                &folder_id,
                reference_date,
                resolve_assignee,
                doc_refs_by_symbolic_id,
                input,
                report,
            )?;
        }
        for cal in &folder.calendars {
            let expected_content = if input.expect_member_additions && !cal.additions.is_empty() {
                let rel_keys = cal
                    .document
                    .relative_dates
                    .as_ref()
                    .map_or(&[][..], |r| r.row_keys.as_slice());
                apply_expected_file_additions(&cal.document, &cal.additions, rel_keys)
            } else {
                cal.document.clone()
            };
            let _ = verify_one_document_local(
                storage,
                blob_store,
                asset_source,
                assets,
                &cal.document,
                &expected_content,
                None,
                &folder_id,
                reference_date,
                resolve_assignee,
                input,
                report,
            )?;
        }
        verify_folders_local(
            storage,
            blob_store,
            asset_source,
            assets,
            &folder.folders,
            &folder_id,
            reference_date,
            resolve_assignee,
            doc_refs_by_symbolic_id,
            input,
            report,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn verify_folder_file_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    file: &ContinuityFolderFile,
    folder_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    doc_refs_by_symbolic_id: &mut StringMap<VerifiedLocalDocRef>,
    input: &VerifySeedLocalInput<'_>,
    report: &mut VerifySeedReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let local_id = seed_local_id(
        input.signing_private_key,
        input.root_id,
        &assets.dataset_sha256,
        &file.document.key,
    )?;
    let doc_id = derive_stable_document_id(&local_id);
    let base_resolved = resolve_seed_document_for_account(
        &file.document,
        &doc_id,
        reference_date,
        resolve_assignee,
    )?;
    let expected_content = if input.expect_member_additions && !file.additions.is_empty() {
        let mut resolved_adds = Vec::with_capacity(file.additions.len());
        let mut any_relative_due = base_resolved.relative_dates.is_some();
        for add in &file.additions {
            if file.document.kind == "todo_list"
                && add
                    .rows
                    .as_ref()
                    .is_some_and(|rs| rs.iter().any(|r| r.get("dueOffsetDays").is_some()))
            {
                any_relative_due = true;
            }
            let (ra, _) = resolve_file_addition_for_account(
                &file.document.kind,
                add,
                &doc_id,
                reference_date,
                resolve_assignee,
            )?;
            resolved_adds.push(ra);
        }
        let rel_keys: Vec<String> = if file.document.kind == "todo_list" {
            vec!["dueDate".to_owned()]
        } else {
            Vec::new()
        };
        let mut next = apply_expected_file_additions(&base_resolved, &resolved_adds, &rel_keys);
        if any_relative_due && next.relative_dates.is_none() {
            next.relative_dates = Some(SeedRelativeDates {
                seed_tag_basis: super::ordered_json::OrderedJson::Null,
                row_keys: vec!["dueDate".to_owned()],
            });
        }
        next
    } else {
        base_resolved
    };
    let verified_doc_ref = verify_one_document_local(
        storage,
        blob_store,
        asset_source,
        assets,
        &file.document,
        &expected_content,
        None,
        folder_id,
        reference_date,
        resolve_assignee,
        input,
        report,
    )?;
    if let Some(ref sym_id) = file.document.id {
        doc_refs_by_symbolic_id.insert(sym_id.clone(), verified_doc_ref);
    }
    Ok(())
}

pub(super) fn verify_folder_links_and_primary_docs_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    folders: &[ContinuityFolder],
    parent_id: &str,
    doc_refs_by_symbolic_id: &StringMap<VerifiedLocalDocRef>,
    signing_private_key: &[u8],
) -> Result<(), SeedError> {
    for folder in folders {
        let folder_id = seed_folder_id(signing_private_key, parent_id, &folder.name)?;
        for sym_id in &folder.linked_documents {
            let Some(doc_ref) = doc_refs_by_symbolic_id.get(sym_id) else {
                return Err(SeedError::VerificationFailed(format!(
                    "Missing linked document target {sym_id} for folder {}",
                    folder.name
                )));
            };
            let links = list_document_container_links(storage, &doc_ref.link_key)?;
            if !links.iter().any(|id| id == &folder_id) {
                return Err(SeedError::VerificationFailed(format!(
                    "Missing multi-folder link {sym_id} -> {}",
                    folder.name
                )));
            }
        }
        if let Some(ref primary_sym) = folder.primary_document {
            if !doc_refs_by_symbolic_id.contains_key(primary_sym) {
                return Err(SeedError::VerificationFailed(format!(
                    "Missing primaryDocument target {primary_sym} for folder {}",
                    folder.name
                )));
            }
            let recon = reconstruct_document_from_storage(
                storage,
                CONTAINER_METADATA_APP_KIND,
                &folder_id,
                1,
            )?;
            let map = recon.doc.get_map("container");
            let actual = match map.get("primaryDocumentId") {
                Some(loro::ValueOrContainer::Value(loro::LoroValue::String(s))) => {
                    Some((*s).clone())
                }
                _ => None,
            };
            if actual.as_deref().is_none_or(|s| s.trim().is_empty()) {
                return Err(SeedError::VerificationFailed(format!(
                    "Primary document missing for folder {}",
                    folder.name
                )));
            }
        }
        verify_folder_links_and_primary_docs_local(
            storage,
            &folder.folders,
            &folder_id,
            doc_refs_by_symbolic_id,
            signing_private_key,
        )?;
    }
    Ok(())
}
