//! Multi-document CRDT seeding builder across all 26 Tearleads document kinds,
//! idempotent local SQLite/blob persistence, collaborative member edit helpers,
//! and signed online `POST /documents` create-plan assembly.

use loro::LoroDoc;
use tearleads_client::ports::StoragePort;
use tearleads_client::projectors::{ProjectedDocumentState, project_document_state};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, replace_document_container_links,
    upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, get_history_checkpoint, save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, add_document_attachments, initialize_document_kind,
    list_document_attachments, list_document_rows, read_document_kind, read_document_text,
    read_raw_structured_fields, set_document_text, to_projector_rows, upsert_document_row,
    write_seed_tag, write_structured_fields,
};
use crate::crdt::{
    create_document, encode_base64, encode_version_vector, export_all_updates,
    export_full_history_snapshot,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::attachments::seed_file_key;

use super::SeedError;
use super::deterministic::{CONTINUITY_NAMESPACE, derive_seed_uuid};
pub use super::document_create_plan::{
    SeededDocumentCreatePlan, build_seeded_document_create_plan,
};
pub use super::document_local_helpers::{
    LocalSeedContainersReport, apply_file_addition_to_doc, apply_file_addition_to_doc_with_options,
    apply_note_addition_to_doc, create_seeded_containers_local, deterministic_addition_row_id,
};
use super::documents::{OWNER_SEED_DOCUMENT_KEY, PreparedAttachment, SeedDocument};
use super::owner_merge::{owner_seed_row_id, record_initial_owner_seeded_markers};

/// Options controlling CRDT snapshot construction for a single seeded document.
#[derive(Clone)]
pub struct SeedDocumentBuildInput<'a> {
    /// Deterministic local document ID (also scopes deterministic row UUIDs and peer ID).
    pub local_id: &'a str,
    /// Continuity document specification (already avatar-resolved if applicable).
    pub document: &'a SeedDocument,
    /// Prepared attachment intents (order preserved in Loro `content`).
    pub attachments: &'a [PreparedAttachment],
    /// Optional `content.seedTag` value written to the Loro document.
    pub seed_tag: Option<&'a str>,
    /// Signing private key used to derive deterministic row UUIDs.
    pub signing_private_key: &'a [u8],
    /// Writer user ID stamped on row attribution (`@createdBy`, `@updatedBy`).
    pub writer_user_id: &'a str,
    /// Canonical ISO-8601 timestamp stamped on row attribution (`@createdAt`, `@updatedAt`).
    pub timestamp_iso: &'a str,
    /// When `true` (default), fails if `project_document_state` reports any validation issues.
    pub strict_validation: bool,
}

impl std::fmt::Debug for SeedDocumentBuildInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedDocumentBuildInput")
            .field("local_id", &self.local_id)
            .field("document", &self.document)
            .field("attachment_count", &self.attachments.len())
            .field("seed_tag", &self.seed_tag)
            .field("signing_private_key", &"<redacted>")
            .field("writer_user_id", &self.writer_user_id)
            .field("timestamp_iso", &self.timestamp_iso)
            .field("strict_validation", &self.strict_validation)
            .finish()
    }
}

/// Built Loro CRDT document with full-history snapshot, initial updates, and
/// verified projector state across any of the 26 Tearleads document kinds.
pub struct BuiltSeedDocument {
    /// Live Loro CRDT document instance.
    pub doc: LoroDoc,
    /// Full-history mergeable Loro snapshot bytes.
    pub snapshot: Vec<u8>,
    /// All-updates Loro binary payload suitable for `initialSync`.
    pub updates: Vec<u8>,
    /// Base64 Loro oplog version vector.
    pub version_vector: String,
    /// Verified projected state from `tearleads-client::projectors::project_document_state`.
    pub projected: ProjectedDocumentState,
    /// Optional `content.seedTag` written into `doc`.
    pub seed_tag: Option<String>,
    /// Attachments written into `content["attachment:<slotId>"]`.
    pub attachments: Vec<DocumentAttachment>,
}

impl std::fmt::Debug for BuiltSeedDocument {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BuiltSeedDocument")
            .field("kind", &self.projected.document_kind)
            .field("title", &self.projected.title)
            .field("snapshot_bytes", &self.snapshot.len())
            .field("updates_bytes", &self.updates.len())
            .field("seed_tag", &self.seed_tag)
            .field("attachment_count", &self.attachments.len())
            .finish_non_exhaustive()
    }
}

/// Builds an initial [`LoroDoc`] snapshot for any of the 26 Tearleads document
/// kinds with structured fields, rows, text, `seedTag`, and attachment intents,
/// validating the resulting document through `project_document_state`.
///
/// # Errors
/// Returns [`SeedError::Crdt`], [`SeedError::Crypto`], or
/// [`SeedError::ProjectorValidation`] when strict validation rejects issues.
pub fn build_seeded_loro_document(
    input: &SeedDocumentBuildInput<'_>,
) -> Result<BuiltSeedDocument, SeedError> {
    let peer_seed = format!("seed:{}:{}", input.local_id, input.document.key);
    let doc = create_document(peer_seed.as_bytes())?;
    initialize_document_kind(&doc, &input.document.kind)?;

    if let Some(ref text) = input.document.text
        && !text.is_empty()
    {
        set_document_text(&doc, text)?;
    }

    if let Some(ref fields) = input.document.fields
        && !fields.is_empty()
    {
        let patch = tearleads_core::canonical::StringMap::from_pairs(
            fields
                .iter()
                .map(|(k, v)| (k.to_owned(), Some(v.to_owned()))),
        );
        write_structured_fields(&doc, &patch)?;
    }

    let is_owner = input.document.key == OWNER_SEED_DOCUMENT_KEY;
    let mut initial_owner_row_ids = Vec::new();
    if let Some(ref rows) = input.document.rows {
        let attribution = DocumentRowAttribution {
            user_id: input.writer_user_id.to_owned(),
            at: input.timestamp_iso.to_owned(),
        };
        for (idx, row) in rows.iter().enumerate() {
            let row_id = match input.document.row_ids.get(idx).and_then(Option::as_deref) {
                Some(explicit) => explicit.to_owned(),
                None if is_owner => {
                    owner_seed_row_id(input.signing_private_key, input.local_id, row)?
                }
                None => seed_row_id(input.signing_private_key, input.local_id, idx)?,
            };
            let row_map = row.to_string_map();
            upsert_document_row(&doc, &row_id, &row_map, &attribution)?;
            if is_owner {
                initial_owner_row_ids.push(row_id);
            }
        }
    }

    if let Some(tag) = input.seed_tag {
        write_seed_tag(&doc, tag)?;
    }

    let intents: Vec<DocumentAttachment> = input
        .attachments
        .iter()
        .map(|att| att.intent.clone())
        .collect();
    if !intents.is_empty() {
        add_document_attachments(&doc, &intents)?;
    }
    if is_owner {
        let field_keys: Vec<String> = input
            .document
            .fields
            .as_ref()
            .map(|f| f.iter().map(|(k, _)| k.to_owned()).collect())
            .unwrap_or_default();
        let slot_ids: Vec<String> = intents.iter().map(|i| i.slot_id.clone()).collect();
        record_initial_owner_seeded_markers(&doc, &field_keys, &initial_owner_row_ids, &slot_ids)?;
    }

    let kind = read_document_kind(&doc);
    let text = read_document_text(&doc);
    let raw_fields = read_raw_structured_fields(&doc);
    let rows = to_projector_rows(&list_document_rows(&doc));
    let projected = project_document_state(&kind, &text, &raw_fields, &rows);
    if input.strict_validation && !projected.field_validation_issues.is_empty() {
        let summary = projected
            .field_validation_issues
            .iter()
            .map(|i| format!("{}: {}", i.field, i.message))
            .collect::<Vec<_>>()
            .join("; ");
        return Err(SeedError::ProjectorValidation {
            key: input.document.key.clone(),
            kind,
            issues: summary,
        });
    }

    let snapshot = export_full_history_snapshot(&doc)?;
    let updates = export_all_updates(&doc)?;
    let version_vector = encode_version_vector(&doc);
    let attachments = list_document_attachments(&doc);
    Ok(BuiltSeedDocument {
        doc,
        snapshot,
        updates,
        version_vector,
        projected,
        seed_tag: input.seed_tag.map(str::to_owned),
        attachments,
    })
}

/// Outcome of idempotent local seeded document creation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalSeedDocumentOutcome {
    /// Document was newly built, persisted, projected, and its attachments stored.
    Created {
        /// Local document ID.
        local_id: String,
        /// Optional server/stable document ID.
        document_id: Option<String>,
        /// Target container ID.
        container_id: String,
        /// Projected display title.
        title: String,
        /// Number of attachment blobs written.
        attachments_written: usize,
    },
    /// Document already existed (non-purged) and was skipped cleanly without overwriting.
    SkippedExisting {
        /// Local document ID.
        local_id: String,
        /// Existing container ID if known.
        container_id: Option<String>,
    },
    /// Document carries terminal `remotely_purged` status and was skipped cleanly.
    SkippedPurged {
        /// Local document ID.
        local_id: String,
    },
}

/// Parameters for [`create_seeded_document_local`].
#[derive(Debug, Clone, Copy)]
pub struct LocalSeedDocumentParams<'a> {
    /// Local document ID.
    pub local_id: &'a str,
    /// Optional stable remote document ID (`None` for purely local offline demo seeds).
    pub document_id: Option<&'a str>,
    /// Container ID to place the document in.
    pub container_id: &'a str,
    /// Owning organization ID.
    pub organization_id: &'a str,
    /// Canonical ISO-8601 timestamp.
    pub timestamp_iso: &'a str,
}

/// Idempotently creates or skips a seeded document locally in SQLite +
/// [`BlobStorePort`], writing `documents`, `document_history_checkpoints`,
/// `document_container_projection`, `document_attachment_blob_projection`,
/// attachment bytes, and full materialized projections.
///
/// # Errors
/// Returns [`SeedError`] on CRDT, projection, blob store, or SQLite failure.
pub fn create_seeded_document_local<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    params: &LocalSeedDocumentParams<'_>,
    build_input: &SeedDocumentBuildInput<'_>,
) -> Result<LocalSeedDocumentOutcome, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    if let Some(existing_doc) = get_document(storage, "documents", params.local_id)? {
        if matches!(
            existing_doc.sync_failure,
            DocumentSyncFailure::RemotelyPurged { .. }
        ) {
            return Ok(LocalSeedDocumentOutcome::SkippedPurged {
                local_id: params.local_id.to_owned(),
            });
        }
        // Never overwrite an existing non-purged document (matches `writeContinuityDocument.ts`).
        let proj =
            tearleads_client::repos::documents::get_document_projection(storage, params.local_id)?;
        return Ok(LocalSeedDocumentOutcome::SkippedExisting {
            local_id: params.local_id.to_owned(),
            container_id: proj.and_then(|p| p.container_id),
        });
    }

    let built = build_seeded_loro_document(build_input)?;
    let mut blob_records = Vec::with_capacity(build_input.attachments.len());
    let mut newly_written_keys: Vec<String> = Vec::new();
    for att in build_input.attachments {
        let storage_key = seed_file_key(&att.intent.content_sha256);
        let existed = blob_store.open_byte_source(&storage_key)?.is_some();
        if let Err(err) = blob_store.write_blob(&storage_key, &att.bytes) {
            for key in newly_written_keys.iter().rev() {
                let _ = blob_store.delete_blob(key);
            }
            return Err(SeedError::Blob(err));
        }
        if !existed {
            newly_written_keys.push(storage_key.clone());
        }
        blob_records.push(AttachmentBlobProjectionRecord {
            local_id: params.local_id.to_owned(),
            slot_id: att.intent.slot_id.clone(),
            blob_id: Some(format!("seed-blob-{}", att.intent.slot_id)),
            storage_key,
            mime_type: att.intent.mime_type.clone(),
            byte_length: i64::try_from(att.intent.byte_length).unwrap_or(i64::MAX),
            content_sha256: att.intent.content_sha256.clone(),
            updated_at: params.timestamp_iso.to_owned(),
            detached_at: None,
        });
    }

    if let Err(err) = persist_seeded_document_local(storage, params, &built, &blob_records) {
        for key in newly_written_keys.iter().rev() {
            let _ = blob_store.delete_blob(key);
        }
        return Err(err);
    }

    Ok(LocalSeedDocumentOutcome::Created {
        local_id: params.local_id.to_owned(),
        document_id: params.document_id.map(str::to_owned),
        container_id: params.container_id.to_owned(),
        title: built.projected.title,
        attachments_written: blob_records.len(),
    })
}

fn persist_seeded_document_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    params: &LocalSeedDocumentParams<'_>,
    built: &BuiltSeedDocument,
    blob_records: &[AttachmentBlobProjectionRecord],
) -> Result<(), SeedError> {
    let snapshot_b64 = encode_base64(&built.snapshot);
    let rev = format!("seed-{}", built.seed_tag.as_deref().unwrap_or("initial"));
    run_in_savepoint(storage, "seed_create_doc_local", |tx| {
        upsert_document(
            tx,
            &DocumentRecord {
                app_kind: "documents".to_owned(),
                local_id: params.local_id.to_owned(),
                document_id: params.document_id.map(str::to_owned),
                access_epoch: 1,
                access_state_hash: None,
                effective_access_level: "admin".to_owned(),
                last_commit_lsn: None,
                pending_base_version: Some(built.version_vector.clone()),
                pull_continuation: None,
                peer_salt: None,
                committed_version: None,
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: built.version_vector.clone(),
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: params.timestamp_iso.to_owned(),
            },
        )?;
        let existing_rev =
            get_history_checkpoint(tx, "documents", params.local_id)?.map(|c| c.revision);
        let saved = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: params.local_id.to_owned(),
                snapshot: snapshot_b64.clone(),
                end_version_vector: built.version_vector.clone(),
                revision: rev.clone(),
                updated_at: params.timestamp_iso.to_owned(),
            },
            existing_rev.as_deref(),
        )?;
        if !saved {
            return Err(RepoError::Conflict(format!(
                "history checkpoint CAS conflict seeding local document {}",
                params.local_id
            )));
        }
        if let Some(doc_id) = params.document_id {
            replace_document_container_links(
                tx,
                doc_id,
                &[params.container_id],
                params.timestamp_iso,
            )?;
        }
        for rec in blob_records {
            upsert_attachment_blob_projection(tx, rec)?;
        }
        let _ = materialize_document_projections(
            tx,
            &built.doc,
            &DocumentMaterializationInput {
                local_id: params.local_id,
                document_id: params.document_id,
                container_id: Some(params.container_id),
                organization_id: Some(params.organization_id),
                icon: None,
                updated_at: params.timestamp_iso,
            },
        )?;
        Ok(())
    })?;
    Ok(())
}

/// Deterministic RFC-4122 row UUID for Continuity seed rows (`{local_id}/row/{idx}`).
///
/// # Errors
/// Returns [`SeedError`] if deterministic UUID derivation fails.
pub(super) fn seed_row_id(
    signing_private_key: &[u8],
    local_id: &str,
    idx: usize,
) -> Result<String, SeedError> {
    derive_seed_uuid(
        signing_private_key,
        CONTINUITY_NAMESPACE,
        &format!("{local_id}/row/{idx}"),
    )
}
