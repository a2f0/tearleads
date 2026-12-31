//! Continuity seed verification (`verifySeed.ts`, `verifySeedContent.ts`, and
//! `verifySeedDownloads.ts` parity): verifies Loro roots, metadata, unformatted
//! text deltas, fields, row attribution, `seedTag`, projector validation,
//! container placement, attachment bindings, and SHA-256 / byte-for-byte
//! attachment payloads both locally and online.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{get_container, list_child_containers};
use tearleads_core::canonical::StringMap;

use crate::blobs::{BlobByteSource, BlobStorePort};
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::SeedError;
use super::deterministic::{
    derive_contacts_system_slot_v1, derive_contacts_system_slot_v2, derive_stable_document_id,
    seed_local_id,
};
use super::documents::{
    OWNER_SEED_DOCUMENT_KEY, SeedDocument, continuity_documents, continuity_folders,
    continuity_seed_tag, owner_seed_document, prepare_continuity_attachments,
    resolve_seed_document_for_account, trash_seed_documents, with_continuity_avatar,
};
use super::spec::{LoadedContinuityAssets, SeedAssetSource, load_continuity_assets};
pub use super::verify_content::{
    check_document_content, check_document_content_with_seed_tag, check_seed_roots,
    check_stored_attachments, stored_seed_rows_match,
};
use super::verify_local_folders::{
    find_seeded_trash_container, verify_folder_links_and_primary_docs_local, verify_folders_local,
};
pub use super::verify_online::{
    OnlineAttachmentVerifyAuth, OnlineAttachmentVerifyTarget, verified_seed_storage_keys,
    verify_document_attachments_online, verify_document_attachments_online_with_resolver,
};
use super::verify_owner::LocalAttachmentVerifyTarget;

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

pub(super) struct VerifyLocalPorts<'a, S: ?Sized, B: ?Sized, A: ?Sized> {
    pub(super) storage: &'a mut S,
    pub(super) blob_store: &'a mut B,
    pub(super) asset_source: &'a mut A,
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
    let mut doc_refs_by_symbolic_id: StringMap<String> = StringMap::new();
    let mut ports = VerifyLocalPorts {
        storage,
        blob_store,
        asset_source,
    };
    let ctx = VerifyLocalContext {
        assets: &assets,
        reference_date: ref_date_for_todos,
        resolve_assignee: &resolve_assignee,
        input,
    };
    verify_root_and_trash_local(
        &mut ports,
        &ctx,
        &contacts_id,
        &mut doc_refs_by_symbolic_id,
        &mut report,
    )?;

    if let Some(ref_date) = input.verify_folders_reference_date {
        let folders = continuity_folders(&assets.spec, ref_date)?;
        verify_folders_local(
            &mut ports,
            &ctx,
            &folders,
            input.root_id,
            &mut doc_refs_by_symbolic_id,
            &mut report,
        )?;
        verify_folder_links_and_primary_docs_local(
            ports.storage,
            &folders,
            input.root_id,
            &doc_refs_by_symbolic_id,
            input.signing_private_key,
        )?;
    }
    Ok(report)
}

pub(super) struct VerifyLocalContext<'a> {
    pub(super) assets: &'a LoadedContinuityAssets,
    pub(super) reference_date: &'a str,
    pub(super) resolve_assignee: &'a dyn Fn(&str) -> Option<String>,
    pub(super) input: &'a VerifySeedLocalInput<'a>,
}

fn verify_root_and_trash_local<S, B, A>(
    ports: &mut VerifyLocalPorts<'_, S, B, A>,
    ctx: &VerifyLocalContext<'_>,
    contacts_id: &str,
    doc_refs_by_symbolic_id: &mut StringMap<String>,
    report: &mut VerifySeedReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    if let Some(owner_doc) = owner_seed_document(
        &ctx.assets.spec,
        Some(ctx.input.writer_user_id),
        ctx.input.owner_encapsulation_public_key_b64,
    ) {
        let doc_ref = verify_one_document_local(
            ports,
            ctx,
            VerifyDocTarget {
                founding_spec: &owner_doc,
                content_spec: &owner_doc,
                local_id_override: ctx.input.owner_self_contact_local_id,
                expected_folder: contacts_id,
            },
            report,
        )?;
        if let Some(ref sym_id) = owner_doc.id {
            doc_refs_by_symbolic_id.insert(sym_id.clone(), doc_ref);
        }
    }

    for doc_spec in continuity_documents(&ctx.assets.spec)? {
        let expected_folder = if doc_spec.kind == "contact" {
            contacts_id
        } else {
            ctx.input.root_id
        };
        let doc_ref = verify_one_document_local(
            ports,
            ctx,
            VerifyDocTarget {
                founding_spec: &doc_spec,
                content_spec: &doc_spec,
                local_id_override: None,
                expected_folder,
            },
            report,
        )?;
        if let Some(ref sym_id) = doc_spec.id {
            doc_refs_by_symbolic_id.insert(sym_id.clone(), doc_ref);
        }
    }

    let trash_docs = trash_seed_documents(&ctx.assets.spec)?;
    if !trash_docs.is_empty() {
        let root_ctr = get_container(ports.storage, ctx.input.root_id)?;
        let org_id = root_ctr.as_ref().map(|c| c.organization_id.as_str());
        let trash_id = find_seeded_trash_container(ports.storage, ctx.input.root_id, org_id)?;
        for doc_spec in &trash_docs {
            let _ = verify_one_document_local(
                ports,
                ctx,
                VerifyDocTarget {
                    founding_spec: doc_spec,
                    content_spec: doc_spec,
                    local_id_override: None,
                    expected_folder: &trash_id,
                },
                report,
            )?;
        }
    }
    Ok(())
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

#[derive(Clone, Copy)]
pub(super) struct VerifyDocTarget<'a> {
    pub(super) founding_spec: &'a SeedDocument,
    pub(super) content_spec: &'a SeedDocument,
    pub(super) local_id_override: Option<&'a str>,
    pub(super) expected_folder: &'a str,
}

pub(super) fn verify_one_document_local<S, B, A>(
    ports: &mut VerifyLocalPorts<'_, S, B, A>,
    ctx: &VerifyLocalContext<'_>,
    target: VerifyDocTarget<'_>,
    report: &mut VerifySeedReport,
) -> Result<String, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let preferred_local_id = match target.local_id_override {
        Some(explicit) => explicit.to_owned(),
        None => seed_local_id(
            ctx.input.signing_private_key,
            ctx.input.root_id,
            &ctx.assets.dataset_sha256,
            &target.founding_spec.key,
        )?,
    };
    let expected_doc_id = derive_stable_document_id(&preferred_local_id);
    let resolved_founding = resolve_seed_document_for_account(
        target.founding_spec,
        &expected_doc_id,
        ctx.reference_date,
        ctx.resolve_assignee,
    )?;
    let resolved_content = if std::ptr::eq(target.founding_spec, target.content_spec) {
        resolved_founding.clone()
    } else {
        resolve_seed_document_for_account(
            target.content_spec,
            &expected_doc_id,
            ctx.reference_date,
            ctx.resolve_assignee,
        )?
    };
    let is_owner = target.founding_spec.key == OWNER_SEED_DOCUMENT_KEY;
    let doc_row = super::verify_owner::resolve_local_fixture_row(
        ports.storage,
        &preferred_local_id,
        &expected_doc_id,
        &target.founding_spec.key,
    )?;
    let local_id = doc_row.local_id.clone();
    let link_key = doc_row
        .document_id
        .clone()
        .unwrap_or_else(|| local_id.clone());
    // A save leaves the checkpoint as it is and adds an update to it.
    let stored = reconstruct_document_from_storage(ports.storage, "documents", &local_id, 1)?;
    // A listed remote owner self-contact whose content has not downloaded yet is
    // deliberately skipped by `seed_continuity_local`; tolerate it here so the
    // immediate post-seed verification does not fail before hydration finishes.
    if is_owner
        && doc_row.document_id.is_some()
        && stored.checkpoint.is_none()
        && stored.tail_rows.is_empty()
    {
        return Ok(link_key);
    }
    super::verify_owner::assert_local_seed_placement(
        ports.storage,
        &doc_row,
        &link_key,
        target.expected_folder,
        &target.founding_spec.key,
    )?;
    if stored.checkpoint.is_none() && stored.tail_rows.is_empty() {
        return Err(SeedError::VerificationFailed(format!(
            "Missing stored content: {}",
            target.founding_spec.key
        )));
    }
    let prepared = prepare_continuity_attachments(
        &preferred_local_id,
        &resolved_founding,
        &ctx.assets.manifest_entries,
        ports.asset_source,
    )?;
    let founding_with_avatar = with_continuity_avatar(&resolved_founding, &prepared);
    let expected_seed_tag = continuity_seed_tag(&founding_with_avatar, &prepared);
    let content_with_avatar = with_continuity_avatar(&resolved_content, &prepared);
    check_document_content_with_seed_tag(
        &content_with_avatar,
        &expected_seed_tag,
        &prepared,
        &stored.doc,
        ctx.input.writer_user_id,
    )?;

    super::verify_owner::verify_local_document_attachments(
        ports.storage,
        ports.blob_store,
        LocalAttachmentVerifyTarget {
            local_id: &local_id,
            fixture_key: &target.founding_spec.key,
            is_owner,
            allow_unhydrated_remote_blobs: is_owner && doc_row.document_id.is_some(),
        },
        &prepared,
        &stored.doc,
        report,
    )?;
    report.documents_verified += 1;
    Ok(link_key)
}
