//! Holds work back that would go to a folder whose signed place has readers that the place
//! did not have where the user wrote it. The rule is in `repos::typed_places`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_client::repos::typed_places::{
    push_json_escaped, waits_for_place, would_wait_for_place,
};
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::sync::SyncError;
use crate::sync::crawl::refuted_roles::fetch_and_verify_destination;
use crate::sync::folders::folder_key_currency::new_document::{
    FolderForNewDocument, target_for_new_document,
};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::transport::http::SyncHttpClient;

pub(in crate::sync) fn list<'v>(value: &'v Value, name: &str) -> &'v [Value] {
    value
        .get(name)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// Appends every reader granted on `state` as quoted `"<type>:<id>"` JSON entries into `out`.
#[inline(never)]
pub(in crate::sync) fn push_readers_json(out: &mut String, state: &Value, mut first: bool) -> bool {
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
pub(in crate::sync) fn encode_readers_json(state: &Value) -> String {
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
    child_prefix: Option<&str>,
    folder: &Value,
) -> Result<(), SyncError> {
    let levels = list(folder, "path");
    if levels.is_empty() {
        return Ok(());
    }
    path.clear();
    readers.clear();
    let mut folder_id = child_prefix;
    if let Some(child) = child_prefix {
        if child.is_empty() || child.contains('/') {
            return Err(SyncError::protocol(
                "folder path names an invalid folder id",
            ));
        }
        path.push_str(child);
        path.push('/');
    }
    let mut first_reader = true;
    // The path is signed from the root down, and kept from the folder up.
    for level in levels.iter().rev() {
        let state = level.get("state");
        let id = state
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && !id.contains('/'))
            .ok_or_else(|| SyncError::protocol("folder path names an invalid folder id"))?;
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

#[inline(never)]
fn encode_signed_places_json(
    projection: &Value,
    child_prefix: Option<&str>,
) -> Result<String, SyncError> {
    let mut places = String::from("[");
    let mut path = String::new();
    let mut readers = String::new();
    let mut first_place = true;
    if child_prefix.is_none() {
        for list_name in ["authorizingContainerPaths", "linkedContainerPublicPaths"] {
            for folder in list(projection, list_name) {
                push_signed_folder_place(
                    &mut places,
                    &mut path,
                    &mut readers,
                    &mut first_place,
                    None,
                    folder,
                )?;
            }
        }
    }
    push_signed_folder_place(
        &mut places,
        &mut path,
        &mut readers,
        &mut first_place,
        child_prefix,
        projection,
    )?;
    places.push(']');
    Ok(places)
}

#[inline(never)]
fn check_signed_place<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    child_prefix: Option<&str>,
    projection: &Value,
    persist: bool,
) -> Result<bool, SyncError> {
    let places = encode_signed_places_json(projection, child_prefix)?;
    let author = &exec.author().signer_user_id;
    Ok(if persist {
        waits_for_place(storage, app_kind, local_id, &places, author)?
    } else {
        would_wait_for_place(storage, app_kind, local_id, &places, author)?
    })
}

/// Whether the work of a document has to wait, because `projection` encrypts it for somebody
/// new. `projection` is the verified one that the work is encrypted with, of the document or
/// of the folder that it is put into.
pub(in crate::sync) fn waits_for_signed_place<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    projection: &Value,
) -> Result<bool, SyncError> {
    check_signed_place(exec, storage, app_kind, local_id, None, projection, true)
}

/// Read-only check of whether a cached projection would hold unsent work, without
/// mutating or clearing any persisted `held_path` rows.
pub(in crate::sync) fn cached_place_needs_refresh<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    projection: &Value,
) -> Result<bool, SyncError> {
    check_signed_place(exec, storage, app_kind, local_id, None, projection, false)
}

/// Read-only check of whether a cached parent/destination projection would hold a
/// `container.create` or `container.move` for `child_id`.
pub(in crate::sync) fn would_wait_for_signed_child_place<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    child_id: &str,
    parent_projection: &Value,
) -> Result<bool, SyncError> {
    check_signed_place(
        exec,
        storage,
        CONTAINER_METADATA_APP_KIND,
        child_id,
        Some(child_id),
        parent_projection,
        false,
    )
}

/// Checks `parent_projection` for a `container.create` or `container.move` of
/// `child_id`, recording `held_path` and returning [`SyncError::HeldByPlace`] if
/// the signed path introduces an unconfirmed reader.
pub(in crate::sync) fn assert_signed_child_place_is_known<S: StoragePort + ?Sized>(
    storage: &mut S,
    author_user_id: &str,
    child_id: &str,
    parent_projection: &Value,
) -> Result<(), SyncError> {
    let places = encode_signed_places_json(parent_projection, Some(child_id))?;
    if waits_for_place(
        storage,
        CONTAINER_METADATA_APP_KIND,
        child_id,
        &places,
        author_user_id,
    )? {
        return Err(SyncError::HeldByPlace);
    }
    Ok(())
}

fn assert_child_place_is_known<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    child_id: &str,
    parent_projection: &Value,
) -> Result<(), SyncError> {
    assert_signed_child_place_is_known(
        storage,
        &exec.author().signer_user_id,
        child_id,
        parent_projection,
    )
}

/// Resolves whether outgoing writes for `(app_kind, local_id, document_id)` wait on a move.
pub(in crate::sync) fn outgoing_after_moves<S: StoragePort + ?Sized>(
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
pub(in crate::sync) fn outgoing_for_place<S: StoragePort + ?Sized>(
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

/// Checks whether a cached document/attachment projection would hold unsent
/// work (only when not already held by a move and the doc has queued edits or
/// pending attachments), without mutating `document_typed_places`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn cached_doc_place_needs_refresh<S: StoragePort + ?Sized>(
    outgoing: OutgoingWrites,
    has_queued_edits: bool,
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
    if !has_queued_edits
        && (app_kind == CONTAINER_METADATA_APP_KIND
            || list_pending_attachments(storage, local_id)?.is_empty())
    {
        return Ok(false);
    }
    cached_place_needs_refresh(exec, storage, app_kind, local_id, projection)
}

/// The folder that a new note is created in, and whether it was read earlier. `None` if the
/// note has to wait. A folder read earlier can be out of date, so only a new read lets it wait.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn folder_for_new_note<S, H, K, R>(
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
    /// Read-only check of whether a cached destination projection would hold a
    /// note link/move, without mutating `document_typed_places`.
    pub(in crate::sync) fn would_wait_for_moved_note(
        &mut self,
        document_id: &str,
        folder: &Value,
    ) -> Result<bool, SyncError> {
        let app_kind = self.exec.default_app_kind.as_str();
        let Some(note) = find_document_by_server_id(self.storage, app_kind, document_id)? else {
            return Ok(false);
        };
        cached_place_needs_refresh(self.exec, self.storage, app_kind, &note.local_id, folder)
    }

    /// The verified parent/destination folder that a child folder is created or
    /// moved into, with current keys and signed place checked before and after renewal.
    ///
    /// # Errors
    /// Returns [`SyncError::HeldByPlace`] if the child folder's work has to wait.
    pub(in crate::sync) fn folder_for_child_place(
        &mut self,
        child_id: &str,
        parent_proj: Value,
        now_iso: &str,
    ) -> Result<Value, SyncError> {
        assert_child_place_is_known(self.exec, self.storage, child_id, &parent_proj)?;
        let folder = self.folder_for_wrapping(parent_proj, now_iso)?;
        assert_child_place_is_known(self.exec, self.storage, child_id, &folder)?;
        Ok(folder)
    }

    /// The folder that a document is put into, with current keys.
    ///
    /// # Errors
    /// Returns [`SyncError::HeldByPlace`] if the document has to wait.
    pub(in crate::sync) fn folder_for_moved_note(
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
        let app_kind = self.exec.default_app_kind.as_str();
        let Some(note) = find_document_by_server_id(self.storage, app_kind, document_id)? else {
            return Ok(());
        };
        if waits_for_signed_place(self.exec, self.storage, app_kind, &note.local_id, folder)? {
            return Err(SyncError::HeldByPlace);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rejects_slash_in_signed_folder_id_and_child_prefix() {
        let spoofed = json!({
            "path": [
                { "state": { "containerId": "shared", "directGrants": [{ "subjectType": "user", "subjectId": "eve" }] } },
                { "state": { "containerId": "root//", "directGrants": [] } },
                { "state": { "containerId": "plans", "directGrants": [] } }
            ]
        });
        assert!(matches!(
            encode_signed_places_json(&spoofed, None),
            Err(SyncError::Protocol(_))
        ));

        let honest = json!({
            "path": [{ "state": { "containerId": "plans", "directGrants": [] } }]
        });
        assert!(matches!(
            encode_signed_places_json(&honest, Some("sub/root")),
            Err(SyncError::Protocol(_))
        ));
    }
}
