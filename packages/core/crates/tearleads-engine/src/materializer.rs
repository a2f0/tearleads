//! Synchronous transactional SQLite projection materializer uniting
//! [`crate::crdt`], [`crate::projectors`], and [`tearleads_client::repos`]
//! inside one atomic SQLite savepoint over [`StoragePort`].

use loro::LoroDoc;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::calendar::{
    DocumentCalendarIndexEntry, DocumentCalendarItem, delete_document_calendar,
    replace_document_calendar,
};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, delete_contact_projection, delete_document_projection,
    has_secondary_document_projections, save_document_avatar_projection, upsert_contact_projection,
    upsert_document_projection,
};
use tearleads_client::repos::search::{
    DocumentSearchEntry, delete_document_search_entry, upsert_document_search_entry,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::crdt::document_shape::{
    list_document_attachments, list_document_rows, serialize_document_attachment_names,
    to_projector_rows,
};
use crate::crdt::encode_version_vector;
use crate::projectors::{
    AvatarAttachment, DocumentFieldValidationIssue, extract_contact_projection,
    extract_document_calendar_projection, extract_document_search_projection,
    project_loro_document_with_projector_rows, resolve_avatar_slot_id,
};

/// Current document search index schema version (`DOCUMENT_SEARCH_INDEX_VERSION`).
pub const DOCUMENT_SEARCH_INDEX_VERSION: i64 = 2;
/// Current document calendar index schema version (`DOCUMENT_CALENDAR_INDEX_VERSION`).
pub const DOCUMENT_CALENDAR_INDEX_VERSION: i64 = 1;

/// Whether a document materialization updates external FTS5 search tables
/// synchronously or leaves them deferred for an open editing session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SearchIndexMode {
    /// Rewrite `document_search_content` and FTS5 tables inside the same savepoint.
    #[default]
    Immediate,
    /// Skip FTS5 projection and writes; `documents.snapshot_end_version` still
    /// advances so search flush, close, idle tick, or backfill catches up.
    Defer,
}

/// Metadata supplied by the caller when materializing a document's projections.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentMaterializationInput<'a> {
    /// Stable device-local document id.
    pub local_id: &'a str,
    /// Server document id once synced.
    pub document_id: Option<&'a str>,
    /// Primary container id (`None` when orphaned).
    pub container_id: Option<&'a str>,
    /// Owning organization id fallback when orphaned.
    pub organization_id: Option<&'a str>,
    /// Optional custom icon slug (`<pack>:<name>`).
    pub icon: Option<&'a str>,
    /// ISO-8601 projection update timestamp.
    pub updated_at: &'a str,
}

/// Secondary projection tables touched by a document materialization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ProjectionSliceChanges {
    /// Whether calendar projection rows were added, updated, or removed.
    pub calendar: bool,
    /// Whether a `contact_projection` row was added, updated, or removed.
    pub contact: bool,
}

/// Summary returned after atomically materializing all SQLite projections for a document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentMaterializationSummary {
    /// Projected document kind.
    pub document_kind: String,
    /// Projected display title.
    pub title: String,
    /// Base64 Loro oplog version vector stamped onto search & calendar index rows.
    pub snapshot_end_version: String,
    /// Field & row validation issues produced by the projector.
    pub field_validation_issues: Vec<DocumentFieldValidationIssue>,
    /// Whether the document was indexed in `document_search_content` + FTS5.
    pub search_indexed: bool,
    /// Number of normalized items written to `document_calendar_items` + FTS5.
    pub calendar_item_count: usize,
    /// Whether `contact_projection` was populated for this document.
    pub contact_projected: bool,
    /// Secondary projection slices whose rows were added, updated, or removed.
    pub slice_changes: ProjectionSliceChanges,
}

pub(crate) fn write_document_calendar_projection<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    snapshot_end_version: &str,
    cal: &tearleads_client::persistence::calendar::NormalizedCalendarProjection,
) -> Result<usize, RepoError> {
    let cal_items: Vec<DocumentCalendarItem> = cal
        .items
        .iter()
        .map(|item| DocumentCalendarItem {
            local_id: local_id.to_owned(),
            item_key: item.item_key.clone(),
            category: item.category.clone(),
            title: item.title.clone(),
            all_day: item.all_day,
            start_date: item.start_date.clone(),
            start_time: item.start_time.clone(),
            end_date: item.end_date.clone(),
            end_time: item.end_time.clone(),
            time_zone: item.time_zone.clone(),
            location: item.location.clone(),
            notes: item.notes.clone(),
            repeat: item.repeat.clone(),
            repeat_interval: i64::from(item.repeat_interval),
            repeat_until: item.repeat_until.clone(),
            exdates: item.exdates.join(","),
            row_id: item.row_id.clone(),
        })
        .collect();
    let count = cal_items.len();
    replace_document_calendar(
        tx,
        &DocumentCalendarIndexEntry {
            local_id: local_id.to_owned(),
            index_version: DOCUMENT_CALENDAR_INDEX_VERSION,
            snapshot_end_version: snapshot_end_version.to_owned(),
            is_calendar_source: cal.source.is_some(),
            calendar_color: cal.source.as_ref().and_then(|s| s.color.clone()),
            calendar_description: cal.source.as_ref().and_then(|s| s.description.clone()),
            calendar_time_zone: cal.source.as_ref().and_then(|s| s.time_zone.clone()),
        },
        &cal_items,
    )?;
    Ok(count)
}

fn sync_calendar_projection<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    snapshot_end_version: &str,
    calendar_projection: Option<
        &tearleads_client::persistence::calendar::NormalizedCalendarProjection,
    >,
) -> Result<usize, RepoError> {
    let Some(cal) = calendar_projection else {
        delete_document_calendar(tx, local_id)?;
        return Ok(0);
    };
    write_document_calendar_projection(tx, local_id, snapshot_end_version, cal)
}

/// Projects `doc` through all 26 Tearleads document projectors and atomically
/// updates every dependent SQLite projection table inside one `SAVEPOINT`:
/// - `document_projection` & `document_projection_text` (always stamping
///   `attachment_names` as a JSON object string, `"{}"` when empty, never
///   `NULL`, matching TypeScript `serializeDocumentAttachmentNames` and
///   `attachmentFilenameBackfill`),
/// - `document_search_content` + FTS5 `word` & `trigram` (or deletes stale
///   search rows for hidden kinds),
/// - `document_calendar_index` + `document_calendar_items` + FTS5 `word` &
///   `trigram`,
/// - `contact_projection` (upserted for `contact`, deleted for all other kinds).
///
/// # Errors
/// Returns [`RepoError`] if any SQLite statement fails (rolling back the entire
/// savepoint).
pub fn materialize_document_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &LoroDoc,
    input: &DocumentMaterializationInput<'_>,
) -> Result<DocumentMaterializationSummary, RepoError> {
    materialize_document_projections_with_search_mode(
        storage,
        doc,
        input,
        SearchIndexMode::Immediate,
    )
}

/// Same as [`materialize_document_projections`] with explicit control over
/// whether external FTS5 search tables are rewritten immediately or deferred.
pub(crate) fn materialize_document_projections_with_search_mode<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &LoroDoc,
    input: &DocumentMaterializationInput<'_>,
    search_mode: SearchIndexMode,
) -> Result<DocumentMaterializationSummary, RepoError> {
    run_in_savepoint(storage, "materialize_local_doc", |tx| {
        let summary =
            materialize_pulled_document_projections_with_search_mode(tx, doc, input, search_mode)?;
        if input.container_id.is_some_and(|id| !id.is_empty()) {
            tearleads_client::repos::typed_places::keep_place_of_new_note(tx, input.local_id)?;
        }
        Ok(summary)
    })
}

pub(crate) fn write_document_search_projection<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    snapshot_end_version: &str,
    search_projection: Option<
        &tearleads_client::persistence::projections::NormalizedDocumentSearchProjection,
    >,
) -> Result<bool, RepoError> {
    if let Some(proj) = search_projection {
        let _ = upsert_document_search_entry(
            tx,
            &DocumentSearchEntry {
                local_id: local_id.to_owned(),
                title: proj.title.clone(),
                structured_text: proj.structured_text.clone(),
                attachment_text: proj.attachment_text.clone(),
                body_text: proj.body_text.clone(),
                type_text: proj.type_text.clone(),
                index_version: DOCUMENT_SEARCH_INDEX_VERSION,
                snapshot_end_version: snapshot_end_version.to_owned(),
            },
        )?;
        Ok(true)
    } else {
        let _ = delete_document_search_entry(tx, local_id)?;
        Ok(false)
    }
}

/// Projects only the FTS5 search row for `local_id` from `doc` and synchronizes
/// `document_search_content` + FTS5 (`word` and `trigram`) at `snapshot_end_version`.
///
/// Returns `Ok(true)` when a searchable row was upserted, or `Ok(false)` when a
/// hidden document kind deleted any stale search entry.
///
/// # Errors
/// Returns [`RepoError`] if any SQLite statement fails.
pub(crate) fn sync_document_search_index_from_doc<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    doc: &LoroDoc,
    snapshot_end_version: &str,
) -> Result<bool, RepoError> {
    let rows = to_projector_rows(&list_document_rows(doc));
    let state = project_loro_document_with_projector_rows(doc, &rows);
    let attachment_names: Vec<String> = list_document_attachments(doc)
        .into_iter()
        .map(|a| a.name)
        .collect();
    let search_projection = extract_document_search_projection(&state, &attachment_names, &rows);
    run_in_savepoint(storage, "sync_doc_search_index", |tx| {
        write_document_search_projection(
            tx,
            local_id,
            snapshot_end_version,
            search_projection.as_ref(),
        )
    })
}

/// Same as [`materialize_document_projections`] for remote-pull settlement,
/// which must not fabricate a local `document_typed_places` entry from a
/// server-supplied projection.
pub(crate) fn materialize_pulled_document_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &LoroDoc,
    input: &DocumentMaterializationInput<'_>,
) -> Result<DocumentMaterializationSummary, RepoError> {
    materialize_pulled_document_projections_with_search_mode(
        storage,
        doc,
        input,
        SearchIndexMode::Immediate,
    )
}

fn materialize_pulled_document_projections_with_search_mode<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &LoroDoc,
    input: &DocumentMaterializationInput<'_>,
    search_mode: SearchIndexMode,
) -> Result<DocumentMaterializationSummary, RepoError> {
    let rows = to_projector_rows(&list_document_rows(doc));
    let state = project_loro_document_with_projector_rows(doc, &rows);
    let attachments = list_document_attachments(doc);
    // Always write a JSON object string (`"{}"` when empty) because `NULL` is
    // reserved for unprojected legacy rows targeted by `attachmentFilenameBackfill`.
    let attachment_names_json = serialize_document_attachment_names(doc);
    let snapshot_end_version = encode_version_vector(doc);
    let search_projection = match search_mode {
        SearchIndexMode::Immediate => {
            let attachment_names: Vec<String> =
                attachments.iter().map(|a| a.name.clone()).collect();
            extract_document_search_projection(&state, &attachment_names, &rows)
        }
        SearchIndexMode::Defer => None,
    };
    let calendar_projection = extract_document_calendar_projection(&state, &rows);
    let avatar_attachments: Vec<AvatarAttachment<'_>> = attachments
        .iter()
        .map(|attachment| AvatarAttachment {
            slot_id: &attachment.slot_id,
            name: &attachment.name,
            mime_type: attachment.mime_type.as_deref(),
            content_sha256: &attachment.content_sha256,
        })
        .collect();
    let avatar_slot_id = resolve_avatar_slot_id(
        &state.document_kind,
        &state.structured_fields,
        &avatar_attachments,
    );

    run_in_savepoint(storage, "materialize_doc_proj", |tx| {
        upsert_document_projection(
            tx,
            &DocumentProjectionRecord {
                local_id: input.local_id.to_owned(),
                document_id: input.document_id.map(str::to_owned),
                container_id: input.container_id.map(str::to_owned),
                organization_id: input.organization_id.map(str::to_owned),
                document_kind: state.document_kind.clone(),
                icon: input.icon.map(str::to_owned),
                title: state.title.clone(),
                updated_at: input.updated_at.to_owned(),
            },
            &state.text,
            Some(attachment_names_json.as_str()),
        )?;
        // Removes the row of a document with no avatar, including one whose
        // kind no longer has a photo gallery.
        save_document_avatar_projection(tx, input.local_id, avatar_slot_id.as_deref())?;

        let search_indexed = match search_mode {
            SearchIndexMode::Defer => false,
            SearchIndexMode::Immediate => write_document_search_projection(
                tx,
                input.local_id,
                &snapshot_end_version,
                search_projection.as_ref(),
            )?,
        };

        let (had_contact, had_calendar) = has_secondary_document_projections(tx, input.local_id)?;

        let calendar_item_count = sync_calendar_projection(
            tx,
            input.local_id,
            &snapshot_end_version,
            calendar_projection.as_ref(),
        )?;
        let calendar_changed = calendar_item_count > 0
            || calendar_projection
                .as_ref()
                .is_some_and(|c| c.source.is_some())
            || had_calendar;

        let contact_projected = if state.document_kind == "contact" {
            let contact_row = extract_contact_projection(
                input.local_id,
                input.document_id,
                input.container_id,
                input.updated_at,
                &state.structured_fields,
            );
            upsert_contact_projection(tx, &contact_row)?;
            true
        } else {
            delete_contact_projection(tx, input.local_id)?;
            false
        };
        let contact_changed = contact_projected || had_contact;

        Ok(DocumentMaterializationSummary {
            document_kind: state.document_kind,
            title: state.title,
            snapshot_end_version,
            field_validation_issues: state.field_validation_issues,
            search_indexed,
            calendar_item_count,
            contact_projected,
            slice_changes: ProjectionSliceChanges {
                calendar: calendar_changed,
                contact: contact_changed,
            },
        })
    })
}

/// Atomically deletes every SQLite projection row for `local_id` across
/// `document_projection`, `document_projection_text`, `document_search_content`
/// (+ FTS5), `document_calendar_*` (+ FTS5), and `contact_projection`.
///
/// # Errors
/// Returns [`RepoError`] if any SQLite statement fails.
pub fn delete_document_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "delete_doc_proj", |tx| {
        let _ = delete_document_search_entry(tx, local_id)?;
        delete_document_calendar(tx, local_id)?;
        delete_contact_projection(tx, local_id)?;
        delete_document_projection(tx, local_id)?;
        Ok(())
    })
}
