//! Holds work back that would go to a folder whose signed place has readers that the place
//! did not have where the user wrote it. The rule is in `repos::typed_places`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_client::repos::typed_places::{clear_held_place, push_json_escaped, waits_for_place};
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use super::SyncError;
use super::executor::DefaultSyncLaneExecutor;
use super::folder_key_currency::new_document::{FolderForNewDocument, target_for_new_document};
use super::http::SyncHttpClient;
use super::projections_citations::HeldProjectionCitations;
use super::refuted_roles::fetch_and_verify_destination;
use super::step_recipient_refresh::MutationPorts;
use crate::editing::DOCUMENTS_APP_KIND as DOCUMENTS;

fn list<'v>(value: &'v Value, name: &str) -> &'v [Value] {
    value
        .get(name)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// Appends every reader granted on `state` as quoted `"<type>:<id>"` JSON entries into `out`.
#[inline(never)]
pub(super) fn push_readers_json(out: &mut String, state: &Value, mut first: bool) -> bool {
    for grant in list(state, "directGrants") {
        let (Some(kind), Some(id)) = (
            grant.get("subjectType").and_then(Value::as_str),
            grant.get("subjectId").and_then(Value::as_str),
        ) else {
            continue;
        };
        if !first {
            out.push(',');
        }
        first = false;
        out.push('"');
        push_json_escaped(out, kind);
        out.push(':');
        push_json_escaped(out, id);
        out.push('"');
    }
    first
}

/// Encodes the signed readers of `state` as a JSON array of `"<type>:<id>"`.
pub(super) fn encode_readers_json(state: &Value) -> String {
    let mut out = String::from("[");
    let _ = push_readers_json(&mut out, state, true);
    out.push(']');
    out
}

fn push_signed_folder_place(
    places: &mut String,
    path: &mut String,
    readers: &mut String,
    first_place: &mut bool,
    folder: &Value,
) -> Result<(), SyncError> {
    let levels = list(folder, "path");
    if levels.is_empty() {
        return Ok(());
    }
    path.clear();
    readers.clear();
    let mut folder_id = None;
    let mut first_reader = true;
    // The path is signed from the root down, and kept from the folder up.
    for level in levels.iter().rev() {
        let state = level.get("state");
        let id = state
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("folder path names no folder"))?;
        folder_id.get_or_insert(id);
        path.push_str(id);
        path.push('/');
        if let Some(st) = state {
            first_reader = push_readers_json(readers, st, first_reader);
        }
    }
    if let Some(id) = folder_id {
        path.push('/');
        if !*first_place {
            places.push(',');
        }
        *first_place = false;
        places.push_str("[\"");
        push_json_escaped(places, id);
        places.push_str("\",\"");
        push_json_escaped(places, path);
        places.push_str("\",[");
        places.push_str(readers);
        places.push_str("]]");
    }
    Ok(())
}

/// Whether the work of a document has to wait, because `projection` encrypts it for somebody
/// new. `projection` is the verified one that the work is encrypted with, of the document or
/// of the folder that it is put into.
#[inline(never)]
pub(super) fn waits_for_signed_place<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    projection: &Value,
) -> Result<bool, SyncError> {
    let mut places = String::from("[");
    let mut path = String::new();
    let mut readers = String::new();
    let mut first_place = true;
    for list_name in ["authorizingContainerPaths", "linkedContainerPublicPaths"] {
        for folder in list(projection, list_name) {
            push_signed_folder_place(
                &mut places,
                &mut path,
                &mut readers,
                &mut first_place,
                folder,
            )?;
        }
    }
    push_signed_folder_place(
        &mut places,
        &mut path,
        &mut readers,
        &mut first_place,
        projection,
    )?;
    places.push(']');
    let author = &exec.author().signer_user_id;
    Ok(waits_for_place(
        storage, app_kind, local_id, &places, author,
    )?)
}

/// Resolves whether outgoing writes for `(app_kind, local_id, document_id)` wait on a move.
pub(super) fn outgoing_after_moves<S: StoragePort + ?Sized>(
    outgoing: OutgoingWrites,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<OutgoingWrites, SyncError> {
    if app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
        Ok(outgoing.after_container_moves(storage, local_id)?)
    } else {
        Ok(outgoing.after_document_moves(storage, local_id, document_id)?)
    }
}

/// What a pass may send of a document once no move holds it back.
pub(super) fn outgoing_for_place<S: StoragePort + ?Sized>(
    outgoing: OutgoingWrites,
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    projection: &Value,
) -> Result<OutgoingWrites, SyncError> {
    if outgoing == OutgoingWrites::Send
        && waits_for_signed_place(exec, storage, app_kind, local_id, projection)?
    {
        return Ok(OutgoingWrites::HeldByPlace);
    }
    Ok(outgoing)
}

/// Clears any provisional `held_path` for `document_id` (looked up by server ID)
/// before retrying a move from a fresh projection.
pub(super) fn clear_held_place_for_server_doc<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<(), SyncError> {
    if let Some(note) = find_document_by_server_id(storage, DOCUMENTS, document_id)? {
        clear_held_place(storage, DOCUMENTS, &note.local_id)?;
    }
    Ok(())
}

/// Checks whether a cached document/attachment projection would hold unsent
/// work (only when not already held by a move); if so, clears any provisional
/// `held_path` and returns `true` so the caller fetches fresh.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub(super) fn cached_doc_place_needs_refresh<S: StoragePort + ?Sized>(
    outgoing: OutgoingWrites,
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    projection: &Value,
) -> Result<bool, SyncError> {
    if outgoing_after_moves(outgoing, storage, app_kind, local_id, document_id)?
        != OutgoingWrites::Send
    {
        return Ok(false);
    }
    cached_place_needs_refresh(exec, storage, app_kind, local_id, projection)
}

/// Checks whether a cached projection would hold unsent work; if so, clears
/// the provisional `held_path` and returns `true` so the caller fetches fresh.
#[inline(never)]
pub(super) fn cached_place_needs_refresh<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    projection: &Value,
) -> Result<bool, SyncError> {
    if waits_for_signed_place(exec, storage, app_kind, local_id, projection)? {
        clear_held_place(storage, app_kind, local_id)?;
        return Ok(true);
    }
    Ok(false)
}

/// The folder that a new note is created in, and whether it was read earlier. `None` if the
/// note has to wait. A folder read earlier can be out of date, so only a new read lets it wait.
#[allow(clippy::too_many_arguments)]
pub(super) fn folder_for_new_note<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    (app_kind, local_id): (&str, &str),
    container_id: &str,
    may_use_cache: bool,
    now_iso: &str,
) -> Result<Option<(FolderForNewDocument, bool)>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut cached = None;
    if may_use_cache {
        cached = exec
            .cached_container_projection(storage, container_id)?
            .cloned();
    }
    if let Some(folder) = &cached
        && cached_place_needs_refresh(exec, storage, app_kind, local_id, folder)?
    {
        cached = None;
    }
    let is_cached = cached.is_some();
    let projection = if let Some(folder) = cached {
        folder
    } else {
        let served =
            fetch_and_verify_destination(exec, storage, client, held, container_id, now_iso)?;
        if waits_for_signed_place(exec, storage, app_kind, local_id, &served)? {
            return Ok(None);
        }
        served
    };
    let folder = target_for_new_document(exec, storage, client, rng, held, projection, now_iso)?;
    // Renewing an outdated key reads the folder again, and the note is encrypted for that.
    let waits = waits_for_signed_place(exec, storage, app_kind, local_id, &folder.projection)?;
    Ok((!waits).then_some((folder, is_cached)))
}

impl<S, H, K, C, R> MutationPorts<'_, '_, S, H, K, C, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// The folder that a document is put into, with current keys.
    ///
    /// # Errors
    /// Returns [`SyncError::HeldByPlace`] if the document has to wait.
    pub(super) fn folder_for_moved_note(
        &mut self,
        document_id: &str,
        projection: Value,
        now_iso: &str,
    ) -> Result<Value, SyncError> {
        self.assert_place_is_known(document_id, &projection)?;
        let folder = self.folder_for_wrapping(projection, now_iso)?;
        // Renewing an outdated key reads the folder again.
        self.assert_place_is_known(document_id, &folder)?;
        Ok(folder)
    }

    fn assert_place_is_known(
        &mut self,
        document_id: &str,
        folder: &Value,
    ) -> Result<(), SyncError> {
        let Some(note) = find_document_by_server_id(self.storage, DOCUMENTS, document_id)? else {
            return Ok(());
        };
        if waits_for_signed_place(self.exec, self.storage, DOCUMENTS, &note.local_id, folder)? {
            return Err(SyncError::HeldByPlace);
        }
        Ok(())
    }
}
