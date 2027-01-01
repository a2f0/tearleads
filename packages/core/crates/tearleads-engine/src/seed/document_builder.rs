//! Multi-document CRDT seeding builder across all 26 Tearleads document kinds,
//! idempotent local SQLite/blob persistence, collaborative member edit helpers,
//! and signed online `POST /documents` create-plan assembly.

use loro::LoroDoc;
use tearleads_client::ports::StoragePort;
use tearleads_client::projectors::{ProjectedDocumentState, project_document_state};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, find_document_by_server_id, get_document,
};

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, add_document_attachments, initialize_document_kind,
    list_document_attachments, list_document_rows, read_document_kind, read_document_text,
    read_raw_structured_fields, set_document_text, to_projector_rows, upsert_document_row,
    write_seed_tag, write_structured_fields,
};
use crate::crdt::{
    create_document, encode_version_vector, export_all_updates, export_full_history_snapshot,
};
use crate::sync::attachments::seed_file_key;

use super::SeedError;
use super::deterministic::{CONTINUITY_NAMESPACE, derive_seed_uuid, derive_stable_document_id};
pub use super::document_create_plan::{
    SeededDocumentCreatePlan, build_document_create_plan, build_seeded_document_create_plan,
};
pub use super::document_local_helpers::{
    FileAdditionApplyOptions, LocalSeedContainersContext, LocalSeedContainersReport,
    apply_file_addition_to_doc, apply_file_addition_to_doc_with_options,
    apply_note_addition_to_doc, create_seeded_containers_local, deterministic_addition_row_id,
};
use super::document_local_persist::{
    build_queued_initial_seed_update, persist_seeded_document_local,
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
    /// Optional per-device/per-run peer seed mixed into the Loro peer ID and
    /// queued update UUID so concurrent devices seeding the same document never
    /// emit conflicting operations under the same `(peer_id, counter)`.
    pub runtime_peer_seed: Option<&'a str>,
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
            .field("runtime_peer_seed", &self.runtime_peer_seed)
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
    let peer_seed = match input.runtime_peer_seed.filter(|s| !s.trim().is_empty()) {
        Some(rt) => format!("seed:{rt}:{}:{}", input.local_id, input.document.key),
        None => format!("seed:{}:{}", input.local_id, input.document.key),
    };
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
    /// Optional stable remote document ID (`None` for device-first syncable
    /// seeds that promote via `POST /documents`; `Some(...)` for `OfflineOnly`
    /// seeds).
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
    let expected_server_id = params
        .document_id
        .map_or_else(|| derive_stable_document_id(params.local_id), str::to_owned);
    let existing_doc = match get_document(storage, "documents", params.local_id)? {
        Some(doc) => Some(doc),
        None => find_document_by_server_id(storage, "documents", &expected_server_id)?,
    };
    if let Some(existing_doc) = existing_doc {
        if matches!(
            existing_doc.sync_failure,
            DocumentSyncFailure::RemotelyPurged { .. }
        ) {
            return Ok(LocalSeedDocumentOutcome::SkippedPurged {
                local_id: existing_doc.local_id,
            });
        }
        // Never overwrite an existing non-purged document (matches `writeContinuityDocument.ts`).
        let proj = tearleads_client::repos::documents::get_document_projection(
            storage,
            &existing_doc.local_id,
        )?;
        return Ok(LocalSeedDocumentOutcome::SkippedExisting {
            local_id: existing_doc.local_id,
            container_id: proj.and_then(|p| p.container_id),
        });
    }

    let device_first_sync = params.document_id.is_none();
    let built = build_seeded_loro_document(build_input)?;
    let written = write_seeded_document_blobs(
        blob_store,
        params,
        build_input.attachments,
        device_first_sync,
    )?;

    let queued_initial = if device_first_sync {
        build_queued_initial_seed_update(
            build_input.signing_private_key,
            params.local_id,
            params.timestamp_iso,
            build_input.runtime_peer_seed,
            &built.updates,
        )?
    } else {
        None
    };

    if let Err(err) = persist_seeded_document_local(
        storage,
        params,
        &built,
        queued_initial.as_ref(),
        &written.blob_records,
        &written.pending_attachments,
    ) {
        for key in written.newly_written_keys.iter().rev() {
            let _ = blob_store.delete_blob(key);
        }
        return Err(err);
    }

    Ok(LocalSeedDocumentOutcome::Created {
        local_id: params.local_id.to_owned(),
        document_id: params.document_id.map(str::to_owned),
        container_id: params.container_id.to_owned(),
        title: built.projected.title,
        attachments_written: written.blob_records.len(),
    })
}

struct WrittenSeedBlobs {
    blob_records: Vec<AttachmentBlobProjectionRecord>,
    pending_attachments: Vec<PendingAttachmentRecord>,
    newly_written_keys: Vec<String>,
}

fn write_seeded_document_blobs<B: BlobStorePort + ?Sized>(
    blob_store: &mut B,
    params: &LocalSeedDocumentParams<'_>,
    attachments: &[PreparedAttachment],
    device_first_sync: bool,
) -> Result<WrittenSeedBlobs, SeedError> {
    let mut blob_records = Vec::with_capacity(attachments.len());
    let mut pending_attachments = Vec::with_capacity(if device_first_sync {
        attachments.len()
    } else {
        0
    });
    let mut newly_written_keys: Vec<String> = Vec::new();
    for att in attachments {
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
        let byte_length = i64::try_from(att.intent.byte_length).unwrap_or(i64::MAX);
        blob_records.push(AttachmentBlobProjectionRecord {
            local_id: params.local_id.to_owned(),
            slot_id: att.intent.slot_id.clone(),
            blob_id: (!device_first_sync).then(|| format!("seed-blob-{}", att.intent.slot_id)),
            storage_key: storage_key.clone(),
            mime_type: att.intent.mime_type.clone(),
            byte_length,
            content_sha256: att.intent.content_sha256.clone(),
            updated_at: params.timestamp_iso.to_owned(),
            detached_at: None,
        });
        if device_first_sync {
            pending_attachments.push(PendingAttachmentRecord {
                local_id: params.local_id.to_owned(),
                slot_id: att.intent.slot_id.clone(),
                name: att.intent.name.clone(),
                mime_type: att.intent.mime_type.clone(),
                storage_key,
                byte_length,
                content_sha256: att.intent.content_sha256.clone(),
                created_at: params.timestamp_iso.to_owned(),
                requeued: false,
                upload: None,
            });
        }
    }
    Ok(WrittenSeedBlobs {
        blob_records,
        pending_attachments,
        newly_written_keys,
    })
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
