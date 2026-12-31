//! Duplicate local-document cleanup and foreign-create failure helpers of
//! document promotion and sync.

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE,
    REFUTED_FOLDER_ROLE_REFUSAL_CODE, clear_document_create_targets, find_document_by_server_id,
    get_document, get_document_projection, list_document_container_links,
    set_document_sync_failure,
};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::intent_ops::delete_local_intent_by_lane_subject;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord};
use tearleads_client::repos::unused_files::delete_synced_document_records;
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::auth::derive_stable_document_id;
use crate::crdt::document_shape::{
    RawFieldValue, list_document_attachments, list_document_rows, read_document_text,
    read_raw_structured_fields,
};
use crate::editing::DOCUMENTS_APP_KIND;
use crate::materializer::delete_document_projections;

use crate::sync::SyncError;
use crate::sync::documents::adopt_decisions::document_creator;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_doc_promote::LocalDocumentPromoteOutcome;
use crate::sync::runner::executor_trust::fetch_and_verify_document_projection;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::remote_reset::{RESET_DOC_COMMON_COLS, run_sync_savepoint};
use crate::sync::transport::remote_reset_clear::queue_whole_document;

const FOREIGN_DOCUMENT_CREATE_MSG: &str =
    "Document create conflict belongs to another container or organization";

const SELF_CONTACT_LOCAL_ID_PREFIX: &str = "self_contact_v1_";

/// Names a profile of an organization, which any of its admins may create.
const ORGANIZATION_PROFILE_LOCAL_ID_PREFIX: &str = "org-profile:";

/// Operation of the incident that [`leave_foreign_document`] records.
const DOCUMENT_ADOPTION_OPERATION: &str = "document.adoption.verify";

pub(in crate::sync) fn is_foreign_document_create_failure(failure: &DocumentSyncFailure) -> bool {
    matches!(
        failure,
        DocumentSyncFailure::Failed { code: Some(c), .. } if c == FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE
    )
}

pub(in crate::sync) fn is_refuted_folder_role_failure(failure: &DocumentSyncFailure) -> bool {
    matches!(
        failure,
        DocumentSyncFailure::Failed { code: Some(c), .. } if c == REFUTED_FOLDER_ROLE_REFUSAL_CODE
    )
}

pub(in crate::sync) fn park_foreign_document_create<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    expected_container_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<LocalDocumentPromoteOutcome, SyncError> {
    let mut parked = false;
    let mut assigned_doc_id: Option<String> = None;
    run_in_savepoint(storage, "park_foreign_doc_create", |tx| {
        let Some(live) = get_document(tx, app_kind, local_id)? else {
            return Ok(());
        };
        if let Some(existing_doc_id) = live.document_id {
            assigned_doc_id = Some(existing_doc_id);
            return Ok(());
        }
        let live_cid = match get_document_projection(tx, local_id)?
            .and_then(|p| p.container_id)
            .filter(|s| !s.is_empty())
        {
            Some(cid) => Some(cid),
            None => list_document_container_links(tx, local_id)?
                .into_iter()
                .next(),
        };
        if live_cid.as_deref() != Some(expected_container_id) {
            return Ok(());
        }
        record_foreign_document_create(tx, app_kind, local_id, now_iso)?;
        clear_document_create_targets(tx, app_kind, local_id)?;
        parked = true;
        Ok(())
    })?;
    if parked {
        Ok(LocalDocumentPromoteOutcome::CreateConflict {
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
        })
    } else {
        Ok(LocalDocumentPromoteOutcome::AlreadyAssigned {
            local_id: local_id.to_owned(),
            document_id: assigned_doc_id,
        })
    }
}

/// A note, and the document of the server that this device holds it for.
#[derive(Clone, Copy)]
pub(in crate::sync) struct HeldNote<'a> {
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) document_id: &'a str,
}

impl<'a> HeldNote<'a> {
    pub(in crate::sync) const fn new(
        app_kind: &'a str,
        local_id: &'a str,
        document_id: &'a str,
    ) -> Self {
        Self {
            app_kind,
            local_id,
            document_id,
        }
    }
}

/// Whether `document_id` is an id that this device or its user gave the note.
fn was_made_here(note: &DocumentRecord, document_id: &str) -> bool {
    note.local_id != document_id
        && (note.recovery_document_id.as_deref() == Some(document_id)
            || derive_stable_document_id(&note.local_id) == document_id)
}

/// Reports whether a note must not sync as the document that `doc_projection`
/// proves, and frees it from that document.
///
/// The server id of a note made on this device follows from the note itself, or
/// from a secret of this user after a purge, so only this user can have created
/// the document of that id. An earlier version took the id from an unsigned
/// listing and could so tie a note to a document that somebody else had created,
/// whose key then protected the note's text. The text of such a note stays, as a
/// copy that cannot sync, and a security incident names the note. All of it waits
/// to be sent again, as the stranger's document may already have got a part. Who
/// moved the document later, and where it is now, do not matter.
///
/// A document that came from the server has the server's id for its local id. It
/// may be anybody's, also after a reset that keeps the id for its recovery.
fn leave_foreign_document<S, R>(
    storage: &mut S,
    rng: &mut R,
    exec: &DefaultSyncLaneExecutor,
    held: HeldNote<'_>,
    doc_projection: VerifiedDocumentHeadRef<'_>,
    api_origin: &str,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let HeldNote {
        app_kind,
        local_id,
        document_id,
    } = held;
    if app_kind != DOCUMENTS_APP_KIND || local_id.starts_with(ORGANIZATION_PROFILE_LOCAL_ID_PREFIX)
    {
        return Ok(false);
    }
    let Some(note) = get_document(storage, app_kind, local_id)? else {
        return Ok(false);
    };
    if note.document_id.is_none() && is_foreign_document_create_failure(&note.sync_failure) {
        return Ok(true);
    }
    if !was_made_here(&note, document_id)
        || document_creator(doc_projection.as_projection())
            == Some(exec.author().signer_user_id.as_str())
    {
        return Ok(false);
    }
    if note.document_id.as_deref() != Some(document_id) {
        // Freed before and moved since: a pass that was asked for earlier ends here.
        return Ok(true);
    }
    run_sync_savepoint(storage, "leave_foreign_document", |tx| {
        free_note_from_document(tx, app_kind, local_id, document_id, now_iso)?;
        queue_whole_document(tx, rng, app_kind, local_id, now_iso)?;
        let incident = SecurityIncidentWrite {
            trust_domain: Some(api_origin.to_owned()),
            code: "signer_mismatch".to_owned(),
            operation: DOCUMENT_ADOPTION_OPERATION.to_owned(),
            object_kind: "document".to_owned(),
            object_id: Some(local_id.to_owned()),
            organization_id: None,
            evidence_hashes: tearleads_core::canonical::StringMap::new(),
            detected_at: now_iso.to_owned(),
            last_detected_at: now_iso.to_owned(),
            occurrence_count: 1,
        };
        let _ = append_security_incident(tx, &incident)?;
        Ok(())
    })?;
    Ok(true)
}

/// Does that for a pass, with the document that it has just read.
pub(in crate::sync) fn leave_foreign_document_in_pass<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    held: HeldNote<'_>,
    doc_projection: VerifiedDocumentHeadRef<'_>,
) -> Result<bool, SyncError> {
    leave_foreign_document(
        deps.storage,
        deps.rng,
        deps.exec,
        held,
        doc_projection,
        deps.env.api_origin,
        deps.env.now_iso,
    )
}

/// Does the same for a note that the user deletes for good. They chose a note of their
/// own, not the document of somebody else, which the deletion would take instead.
pub(in crate::sync) fn is_freed_before_purge<S, H, K, R>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    rng: &mut R,
    client: &SyncHttpClient<'_, H, K>,
    held: HeldNote<'_>,
    doc_projection: VerifiedDocumentHeadRef<'_>,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let api_origin = client.api_origin();
    leave_foreign_document(
        storage,
        rng,
        exec,
        held,
        doc_projection,
        api_origin,
        now_iso,
    )
}

/// Does the same for a note that waits to be moved, before its move is sent: the
/// move would change the folders of somebody else's document, and would hold the
/// note's own check back for as long as it is refused.
pub(in crate::sync) fn leave_foreign_document_before_move<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    rng: &mut R,
    client: &mut SyncHttpClient<'_, H, K>,
    citations: &mut HeldProjectionCitations,
    waiting_move: &LocalIntentRecord,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let document_id = waiting_move.subject_id.as_str();
    let app_kind = exec.default_app_kind.clone();
    let note = find_document_by_server_id(storage, &app_kind, document_id)?;
    // The move of any other document goes on without this read.
    let Some(note) = note.filter(|note| was_made_here(note, document_id)) else {
        return Ok(false);
    };
    let cached = exec.cached_document_projection(storage, document_id)?;
    let doc_projection = if let Some(cached) = cached {
        cached
    } else {
        // The move finds it in the cache, so this is no request of its own.
        let read = fetch_and_verify_document_projection(
            exec,
            storage,
            client,
            citations,
            document_id,
            now_iso,
        )?;
        exec.insert_verified_doc_projection(document_id.to_owned(), read.clone());
        read
    };
    let held = HeldNote {
        app_kind: &app_kind,
        local_id: &note.local_id,
        document_id,
    };
    let api_origin = client.api_origin();
    leave_foreign_document(
        storage,
        rng,
        exec,
        held,
        VerifiedDocumentHeadRef::from_verified(&doc_projection),
        api_origin,
        now_iso,
    )
}

pub(in crate::sync) fn free_note_from_document<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let text = |value: &str| SqlValue::Text(value.to_owned());
    let _ = tx.exec(&SqlQuery {
        sql: format!(
            r#"UPDATE "documents"
               SET {RESET_DOC_COMMON_COLS}, effective_access_level = 'admin'
               WHERE app_kind = ?1 AND local_id = ?2"#
        ),
        bindings: vec![text(app_kind), text(local_id)],
    })?;
    for (sql, id) in [
        (
            r#"UPDATE "document_projection" SET document_id = NULL WHERE local_id = ?1"#,
            local_id,
        ),
        (
            r#"UPDATE "contact_projection" SET document_id = NULL WHERE local_id = ?1"#,
            local_id,
        ),
        (
            r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#,
            document_id,
        ),
        (
            r#"DELETE FROM "document_listing_revalidations" WHERE document_id = ?1"#,
            document_id,
        ),
    ] {
        let _ = tx.exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: vec![text(id)],
        })?;
    }
    let placement = LocalIntentLane::DocumentPlacement;
    let _ = delete_local_intent_by_lane_subject(tx, placement, document_id)?;
    record_foreign_document_create(tx, app_kind, local_id, now_iso)
}

fn record_foreign_document_create<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let _ = set_document_sync_failure(
        tx,
        app_kind,
        local_id,
        &DocumentSyncFailure::Failed {
            code: Some(FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE.to_owned()),
            message: FOREIGN_DOCUMENT_CREATE_MSG.to_owned(),
            attempted_at: now_iso.to_owned(),
        },
        now_iso,
    )?;
    Ok(())
}

pub(in crate::sync) fn is_unedited_auto_self_contact_duplicate<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    existing_remote: &DocumentRecord,
    container_id: &str,
) -> Result<bool, SyncError> {
    if app_kind != crate::editing::DOCUMENTS_APP_KIND
        || !local_id.starts_with(SELF_CONTACT_LOCAL_ID_PREFIX)
    {
        return Ok(false);
    }
    let remote_links = list_document_container_links(
        storage,
        existing_remote
            .document_id
            .as_deref()
            .unwrap_or(&existing_remote.local_id),
    )?;
    if !remote_links.iter().any(|cid| cid == container_id) {
        return Ok(false);
    }
    let Ok(rec) = reconstruct_document_from_storage(storage, app_kind, local_id, 1) else {
        return Ok(false);
    };
    if !read_document_text(&rec.doc).trim().is_empty()
        || !list_document_rows(&rec.doc).is_empty()
        || !list_document_attachments(&rec.doc).is_empty()
    {
        return Ok(false);
    }
    Ok(read_raw_structured_fields(&rec.doc)
        .into_sorted_vec()
        .into_iter()
        .all(|(k, v)| {
            matches!(k.as_str(), "isSelf" | "userId" | "encapsulationPublicKey")
                || matches!(v, RawFieldValue::Null)
                || matches!(v, RawFieldValue::String(ref s) if s.trim().is_empty())
        }))
}

pub(in crate::sync) fn discard_unedited_auto_self_contact_duplicate<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    existing_remote: &DocumentRecord,
    container_id: &str,
) -> Result<bool, SyncError> {
    if !is_unedited_auto_self_contact_duplicate(
        storage,
        app_kind,
        local_id,
        existing_remote,
        container_id,
    )? {
        return Ok(false);
    }
    delete_document_projections(storage, local_id)?;
    let _ = delete_synced_document_records(storage, app_kind, local_id)?;
    Ok(true)
}

/// Drops the copy of a document that a listing made before the document's own create was
/// known to have arrived. Reports whether it did.
///
/// A copy that holds something unsent stays: edits, or files that wait for their upload.
/// Edits are sent first, so files can wait alone.
pub(in crate::sync) fn discard_unedited_discovery_shell<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<bool, RepoError> {
    let Some(existing_remote) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(false);
    };
    if existing_remote.local_id == local_id
        || existing_remote.local_id != document_id
        || has_queued_history_updates(storage, app_kind, &existing_remote.local_id)?
        || !list_pending_attachments(storage, &existing_remote.local_id)?.is_empty()
    {
        return Ok(false);
    }
    delete_document_projections(storage, &existing_remote.local_id)?;
    let _ = delete_synced_document_records(storage, app_kind, &existing_remote.local_id)?;
    Ok(true)
}
