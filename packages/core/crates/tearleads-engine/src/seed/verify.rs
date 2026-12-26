//! Continuity seed verification (`verifySeed.ts`, `verifySeedContent.ts`, and
//! `verifySeedDownloads.ts` parity): verifies Loro roots, metadata, unformatted
//! text deltas, fields, row attribution, `seedTag`, projector validation,
//! container placement, attachment bindings, and SHA-256 / byte-for-byte
//! attachment payloads both locally and online.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::containers::{get_container, list_child_containers};
use tearleads_client::repos::documents::{
    get_document, get_document_projection, list_document_container_links,
};
use tearleads_core::canonical::StringMap;

use crate::blobs::{BlobByteSource, BlobStorePort};
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::SeedError;
use super::deterministic::{
    derive_contacts_system_slot_v1, derive_contacts_system_slot_v2,
    derive_organization_trash_system_slot, derive_stable_document_id, seed_local_id,
};
use super::documents::{
    SeedDocument, continuity_documents, continuity_folders, continuity_seed_tag,
    owner_seed_document, prepare_continuity_attachments, resolve_seed_document_for_account,
    trash_seed_documents, with_continuity_avatar,
};
use super::spec::{LoadedContinuityAssets, SeedAssetSource, load_continuity_assets};
pub use super::verify_content::{
    check_document_content, check_document_content_with_seed_tag, check_seed_roots,
    check_stored_attachments, stored_seed_rows_match,
};
use super::verify_local_folders::{
    verify_folder_links_and_primary_docs_local, verify_folders_local,
};
pub use super::verify_online::{
    verified_seed_storage_keys, verify_document_attachments_online,
    verify_document_attachments_online_with_resolver,
};

const VERIFY_CHUNK_BYTES: usize = 256 * 1024;

/// Summary returned by [`verify_seed_local`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifySeedReport {
    /// Total verified Continuity documents.
    pub documents_verified: usize,
    /// Total verified Continuity folders (when folder verification is enabled).
    pub folders_verified: usize,
    /// Total verified attachments.
    pub attachments_verified: usize,
    /// Total verified plaintext attachment bytes.
    pub plaintext_bytes_verified: u64,
}

/// Checks whether a document's discovered container equals `expected_folder`
/// and its linked container list includes `expected_folder`
/// (`verifySeedDownloads.ts::hasSeedPlacement`).
#[must_use]
pub fn has_seed_placement(links: &[String], discovered_in: &str, expected_folder: &str) -> bool {
    discovered_in == expected_folder && links.iter().any(|id| id == expected_folder)
}

/// Verifies that a document's synced `document_id` and `access_state_hash`
/// did not drift during verification (`checkSyncedPlacement`).
///
/// # Errors
/// Returns [`SeedError::VerificationFailed`] on mismatch.
pub fn check_synced_placement(
    fixture_key: &str,
    expected_document_id: &str,
    expected_access_state_hash: &str,
    stored_document_id: Option<&str>,
    stored_access_state_hash: Option<&str>,
) -> Result<(), SeedError> {
    if stored_document_id != Some(expected_document_id)
        || stored_access_state_hash != Some(expected_access_state_hash)
    {
        return Err(SeedError::VerificationFailed(format!(
            "Seed placement changed during verification: {fixture_key}"
        )));
    }
    Ok(())
}

/// Verifies `source` matches `expected` byte-for-byte in `256 KiB` chunks
/// without allocating a full-file copy (`verifySeedDownloads.ts::checkSeedBytes`).
///
/// # Errors
/// Returns [`SeedError::VerificationFailed`] if length or bytes differ.
pub fn verify_seed_bytes(
    source: &dyn BlobByteSource,
    expected: &[u8],
    label: &str,
) -> Result<(), SeedError> {
    if source.byte_length() != (expected.len() as u64) {
        return Err(SeedError::VerificationFailed(format!(
            "Attachment bytes differ: {label}"
        )));
    }
    let mut offset = 0_usize;
    while offset < expected.len() {
        let len = (expected.len() - offset).min(VERIFY_CHUNK_BYTES);
        let chunk = source.read_range(offset as u64, len).map_err(|_| {
            SeedError::VerificationFailed(format!("Attachment bytes differ: {label}"))
        })?;
        let Some(exp_slice) = expected.get(offset..offset + len) else {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment bytes differ: {label}"
            )));
        };
        if chunk.as_slice() != exp_slice {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment bytes differ: {label}"
            )));
        }
        offset += len;
    }
    Ok(())
}

/// Parameters for [`verify_seed_local`].
#[derive(Clone)]
pub struct VerifySeedLocalInput<'a> {
    /// Personal root container ID.
    pub root_id: &'a str,
    /// Writer user ID expected on row attribution.
    pub writer_user_id: &'a str,
    /// Root signing private key used to derive deterministic seed IDs.
    pub signing_private_key: &'a [u8],
    /// Optional epoch-1 user encryption secret key (for v2 Contacts slot lookup).
    pub epoch1_user_encryption_secret_key: Option<&'a [u8]>,
    /// Optional explicit `YYYY-MM-DD` anchor date for verifying folder calendars
    /// (when `Some`, also verifies folder hierarchy and folder documents).
    pub verify_folders_reference_date: Option<&'a str>,
    /// When `true`, expects collaborative folder note/file/calendar additions seeded with
    /// `SeedContinuityLocalInput::apply_member_additions = true` while still
    /// verifying the founding `seedTag`. Leave `false` to match owner-only CLI
    /// `verify-seed`.
    pub expect_member_additions: bool,
    /// Optional canonical self-contact local ID (`self_contact_v1_<signing_fingerprint>`) for `spec.owner`.
    pub owner_self_contact_local_id: Option<&'a str>,
    /// Optional base64 ML-KEM-1024 root encapsulation public key stamped on `spec.owner`.
    pub owner_encapsulation_public_key_b64: Option<&'a str>,
}

impl std::fmt::Debug for VerifySeedLocalInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VerifySeedLocalInput")
            .field("root_id", &self.root_id)
            .field("writer_user_id", &self.writer_user_id)
            .field(
                "verify_folders_reference_date",
                &self.verify_folders_reference_date,
            )
            .field("expect_member_additions", &self.expect_member_additions)
            .finish_non_exhaustive()
    }
}

/// Verifies a locally seeded SQLite database + [`BlobStorePort`] against the
/// Continuity dataset in `asset_source`: checks the Contacts system container,
/// every expected document's placement, full Loro CRDT content, projections,
/// and attachment byte-for-byte / SHA-256 parity.
///
/// # Errors
/// Returns [`SeedError::VerificationFailed`] on any missing container, missing
/// document, tampered field/text/formatting/metadata, wrong placement, or
/// corrupted attachment bytes.
pub fn verify_seed_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    input: &VerifySeedLocalInput<'_>,
) -> Result<VerifySeedReport, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let assets = load_continuity_assets(asset_source)?;
    let contacts_id = find_seeded_contacts_container(
        storage,
        input.root_id,
        input.signing_private_key,
        input.epoch1_user_encryption_secret_key,
    )?;

    let mut report = VerifySeedReport {
        documents_verified: 0,
        folders_verified: 0,
        attachments_verified: 0,
        plaintext_bytes_verified: 0,
    };

    let ref_date_for_todos = input.verify_folders_reference_date.unwrap_or("2026-01-01");
    let owner_contact_id = assets.spec.owner.as_ref().map(|o| o.id.as_str());
    let resolve_assignee = |contact_id: &str| -> Option<String> {
        if owner_contact_id == Some(contact_id) {
            Some(input.writer_user_id.to_owned())
        } else {
            None
        }
    };
    let mut doc_ids_by_symbolic_id: StringMap<String> = StringMap::new();
    verify_root_and_trash_local(
        storage,
        blob_store,
        asset_source,
        &assets,
        &contacts_id,
        ref_date_for_todos,
        &resolve_assignee,
        &mut doc_ids_by_symbolic_id,
        input,
        &mut report,
    )?;

    if let Some(ref_date) = input.verify_folders_reference_date {
        let folders = continuity_folders(&assets.spec, ref_date)?;
        verify_folders_local(
            storage,
            blob_store,
            asset_source,
            &assets,
            &folders,
            input.root_id,
            ref_date,
            &resolve_assignee,
            &mut doc_ids_by_symbolic_id,
            input,
            &mut report,
        )?;
        verify_folder_links_and_primary_docs_local(
            storage,
            &folders,
            input.root_id,
            &doc_ids_by_symbolic_id,
            input.signing_private_key,
        )?;
    }
    Ok(report)
}

#[allow(clippy::too_many_arguments)]
fn verify_root_and_trash_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    contacts_id: &str,
    ref_date_for_todos: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    doc_ids_by_symbolic_id: &mut StringMap<String>,
    input: &VerifySeedLocalInput<'_>,
    report: &mut VerifySeedReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    if let Some(owner_doc) = owner_seed_document(
        &assets.spec,
        Some(input.writer_user_id),
        input.owner_encapsulation_public_key_b64,
    ) {
        let doc_id = verify_one_document_local(
            storage,
            blob_store,
            asset_source,
            assets,
            &owner_doc,
            &owner_doc,
            input.owner_self_contact_local_id,
            contacts_id,
            ref_date_for_todos,
            resolve_assignee,
            input,
            report,
        )?;
        if let Some(ref sym_id) = owner_doc.id {
            doc_ids_by_symbolic_id.insert(sym_id.clone(), doc_id);
        }
    }

    for doc_spec in continuity_documents(&assets.spec)? {
        let expected_folder = if doc_spec.kind == "contact" {
            contacts_id
        } else {
            input.root_id
        };
        let doc_id = verify_one_document_local(
            storage,
            blob_store,
            asset_source,
            assets,
            &doc_spec,
            &doc_spec,
            None,
            expected_folder,
            ref_date_for_todos,
            resolve_assignee,
            input,
            report,
        )?;
        if let Some(ref sym_id) = doc_spec.id {
            doc_ids_by_symbolic_id.insert(sym_id.clone(), doc_id);
        }
    }

    let trash_docs = trash_seed_documents(&assets.spec)?;
    if !trash_docs.is_empty() {
        let root_ctr = get_container(storage, input.root_id)?;
        let org_id = root_ctr.as_ref().map(|c| c.organization_id.as_str());
        let trash_id = find_seeded_trash_container(storage, input.root_id, org_id)?;
        for doc_spec in &trash_docs {
            let _ = verify_one_document_local(
                storage,
                blob_store,
                asset_source,
                assets,
                doc_spec,
                doc_spec,
                None,
                &trash_id,
                ref_date_for_todos,
                resolve_assignee,
                input,
                report,
            )?;
        }
    }
    Ok(())
}

fn find_seeded_trash_container<S: StoragePort + ?Sized>(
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

fn find_seeded_contacts_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    signing_private_key: &[u8],
    epoch1_user_encryption_secret_key: Option<&[u8]>,
) -> Result<String, SeedError> {
    let v1_slot = derive_contacts_system_slot_v1(signing_private_key)?;
    let v2_slot = match epoch1_user_encryption_secret_key {
        Some(k) => Some(derive_contacts_system_slot_v2(k)?),
        None => None,
    };
    let children = list_child_containers(storage, root_id)?;
    children
        .iter()
        .find(|c| {
            c.system_slot.as_deref() == Some(v1_slot.as_str())
                || v2_slot
                    .as_deref()
                    .is_some_and(|s2| c.system_slot.as_deref() == Some(s2))
        })
        .map(|c| c.id.clone())
        .ok_or_else(|| SeedError::VerificationFailed("Missing seeded Contacts folder.".to_owned()))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn verify_one_document_local<S, B, A>(
    storage: &mut S,
    blob_store: &mut B,
    asset_source: &mut A,
    assets: &LoadedContinuityAssets,
    founding_spec: &SeedDocument,
    content_spec: &SeedDocument,
    local_id_override: Option<&str>,
    expected_folder: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    input: &VerifySeedLocalInput<'_>,
    report: &mut VerifySeedReport,
) -> Result<String, SeedError>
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
            &founding_spec.key,
        )?,
    };
    let expected_doc_id = derive_stable_document_id(&local_id);
    let resolved_founding = resolve_seed_document_for_account(
        founding_spec,
        &expected_doc_id,
        reference_date,
        resolve_assignee,
    )?;
    let resolved_content = if std::ptr::eq(founding_spec, content_spec) {
        resolved_founding.clone()
    } else {
        resolve_seed_document_for_account(
            content_spec,
            &expected_doc_id,
            reference_date,
            resolve_assignee,
        )?
    };
    let doc_row = get_document(storage, "documents", &local_id)?.ok_or_else(|| {
        SeedError::VerificationFailed(format!("Missing fixture: {}", founding_spec.key))
    })?;
    if doc_row.document_id.as_deref() != Some(expected_doc_id.as_str()) {
        return Err(SeedError::VerificationFailed(format!(
            "Document ID mismatch: {}",
            founding_spec.key
        )));
    }
    let proj = get_document_projection(storage, &local_id)?.ok_or_else(|| {
        SeedError::VerificationFailed(format!("Missing projection: {}", founding_spec.key))
    })?;
    let links = list_document_container_links(storage, &expected_doc_id)?;
    let discovered_in = proj.container_id.as_deref().unwrap_or("");
    if !has_seed_placement(&links, discovered_in, expected_folder) {
        return Err(SeedError::VerificationFailed(format!(
            "Could not verify seed creator and placement: {}",
            founding_spec.key
        )));
    }
    // A save leaves the checkpoint as it is and adds an update to it.
    let stored = reconstruct_document_from_storage(storage, "documents", &local_id, 1)?;
    if stored.checkpoint.is_none() {
        return Err(SeedError::VerificationFailed(format!(
            "Missing stored content: {}",
            founding_spec.key
        )));
    }
    let prepared = prepare_continuity_attachments(
        &local_id,
        &resolved_founding,
        &assets.manifest_entries,
        asset_source,
    )?;
    let founding_with_avatar = with_continuity_avatar(&resolved_founding, &prepared);
    let expected_seed_tag = continuity_seed_tag(&founding_with_avatar, &prepared);
    let content_with_avatar = with_continuity_avatar(&resolved_content, &prepared);
    check_document_content_with_seed_tag(
        &content_with_avatar,
        &expected_seed_tag,
        &prepared,
        &stored.doc,
        input.writer_user_id,
    )?;

    let held = list_attachment_blob_projections(storage, &local_id)?;
    let by_slot = tearleads_core::canonical::StringMap::from_pairs(
        held.iter()
            .filter(|r| r.detached_at.is_none())
            .map(|r| (r.slot_id.clone(), r)),
    );
    for att in &prepared {
        let label = format!("{} / {}", founding_spec.key, att.intent.name);
        let Some(&rec) = by_slot.get(att.intent.slot_id.as_str()) else {
            return Err(SeedError::VerificationFailed(format!(
                "Missing attachment projection: {label}"
            )));
        };
        let Some(source) = blob_store.open_byte_source(&rec.storage_key)? else {
            return Err(SeedError::VerificationFailed(format!(
                "Missing attachment bytes: {label}"
            )));
        };
        verify_seed_bytes(&*source, &att.bytes, &label)?;
        report.attachments_verified += 1;
        report.plaintext_bytes_verified += att.intent.byte_length;
    }
    report.documents_verified += 1;
    Ok(expected_doc_id)
}
