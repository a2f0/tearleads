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
use crate::sync::crawl::places::places_parse::{
    SignedGrantRef, SignedPlaceLevelSpan, SignedProjectionPlaces, parse_signed_projection_places,
};
use crate::sync::crawl::refuted_roles::fetch_and_verify_destination;
use crate::sync::folders::folder_key_currency::new_document::{
    FolderForNewDocument, target_for_new_document,
};
use crate::sync::ids::{ContainerId, DocumentId};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::transport::http::SyncHttpClient;

/// Appends every parsed reader grant as quoted `"<type>:<id>"` JSON entries into `out`.
#[inline(never)]
pub(in crate::sync) fn push_readers_json(
    out: &mut String,
    grants: &[SignedGrantRef<'_>],
    mut first: bool,
) -> bool {
    for grant in grants {
        if !first {
            out.push(',');
        }
        first = false;
        out.push('"');
        push_json_escaped(out, grant.subject_type);
        out.push(':');
        push_json_escaped(out, grant.subject_id);
        out.push('"');
    }
    first
}

/// Encodes the signed readers of a manifest state as a JSON array of `"<type>:<id>"`.
pub(in crate::sync) fn encode_readers_json(grants: &[SignedGrantRef<'_>]) -> String {
    let mut out = String::from("[");
    let _ = push_readers_json(&mut out, grants, true);
    out.push(']');
    out
}

fn push_signed_folder_place(
    places: &mut String,
    path: &mut String,
    readers: &mut String,
    first_place: &mut bool,
    child_prefix: Option<&str>,
    levels: &[SignedPlaceLevelSpan<'_>],
    grants: &[SignedGrantRef<'_>],
) {
    if levels.is_empty() {
        return;
    }
    path.clear();
    readers.clear();
    let mut folder_id = child_prefix;
    if let Some(child) = child_prefix {
        path.push_str(child);
        path.push('/');
    }
    let mut first_reader = true;
    // The path is signed from the root down, and kept from the folder up.
    for level in levels.iter().rev() {
        folder_id.get_or_insert(level.container_id);
        path.push_str(level.container_id);
        path.push('/');
        let level_grants = grants
            .get(level.grant_start..level.grant_end)
            .unwrap_or(&[]);
        first_reader = push_readers_json(readers, level_grants, first_reader);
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
}

#[inline(never)]
fn encode_signed_places_json(parsed: &SignedProjectionPlaces<'_>) -> String {
    let mut places = String::from("[");
    let mut path = String::new();
    let mut readers = String::new();
    let mut first_place = true;
    let mut start = 0;
    for &end in &parsed.path_ends {
        if let Some(levels) = parsed.levels.get(start..end) {
            push_signed_folder_place(
                &mut places,
                &mut path,
                &mut readers,
                &mut first_place,
                parsed.child_prefix,
                levels,
                &parsed.grants,
            );
        }
        start = end;
    }
    places.push(']');
    places
}

#[inline(never)]
fn check_signed_place<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    places: &SignedProjectionPlaces<'_>,
    persist: bool,
) -> Result<bool, SyncError> {
    let encoded = encode_signed_places_json(places);
    let author = &exec.author().signer_user_id;
    Ok(if persist {
        waits_for_place(storage, app_kind, local_id, &encoded, author)?
    } else {
        would_wait_for_place(storage, app_kind, local_id, &encoded, author)?
    })
}

/// Whether the work of a document has to wait, because `places` encrypts it for somebody
/// new. `places` is parsed from the verified projection that the work is encrypted with,
/// of the document or of the folder that it is put into.
pub(in crate::sync) fn waits_for_signed_place<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    places: &SignedProjectionPlaces<'_>,
) -> Result<bool, SyncError> {
    check_signed_place(exec, storage, app_kind, local_id, places, true)
}

/// Read-only check of whether a cached projection would hold unsent work, without
/// mutating or clearing any persisted `held_path` rows.
pub(in crate::sync) fn cached_place_needs_refresh<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    places: &SignedProjectionPlaces<'_>,
) -> Result<bool, SyncError> {
    check_signed_place(exec, storage, app_kind, local_id, places, false)
}

/// Read-only check of whether a cached parent/destination projection would hold a
/// `container.create` or `container.move` for `child_id`.
pub(in crate::sync) fn would_wait_for_signed_child_place<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    child_id: &str,
    places: &SignedProjectionPlaces<'_>,
) -> Result<bool, SyncError> {
    check_signed_place(
        exec,
        storage,
        CONTAINER_METADATA_APP_KIND,
        child_id,
        places,
        false,
    )
}

/// Checks `places` for a `container.create` or `container.move` of
/// `child_id`, recording `held_path` and returning [`SyncError::HeldByPlace`] if
/// the signed path introduces an unconfirmed reader.
pub(in crate::sync) fn assert_signed_child_place_is_known<S: StoragePort + ?Sized>(
    storage: &mut S,
    author_user_id: &str,
    child_id: &str,
    places: &SignedProjectionPlaces<'_>,
) -> Result<(), SyncError> {
    let encoded = encode_signed_places_json(places);
    if waits_for_place(
        storage,
        CONTAINER_METADATA_APP_KIND,
        child_id,
        &encoded,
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
    places: &SignedProjectionPlaces<'_>,
) -> Result<(), SyncError> {
    assert_signed_child_place_is_known(storage, &exec.author().signer_user_id, child_id, places)
}

/// Resolves whether outgoing writes for `(app_kind, local_id, document_id)` wait on a move.
pub(in crate::sync) fn outgoing_after_moves<S: StoragePort + ?Sized>(
    outgoing: OutgoingWrites,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<OutgoingWrites, SyncError> {
    if app_kind == CONTAINER_METADATA_APP_KIND {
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
    places: &SignedProjectionPlaces<'_>,
) -> Result<OutgoingWrites, SyncError> {
    if outgoing == OutgoingWrites::Send
        && waits_for_signed_place(exec, storage, app_kind, local_id, places)?
    {
        return Ok(OutgoingWrites::HeldByPlace);
    }
    Ok(outgoing)
}

/// Inputs for [`cached_doc_place_needs_refresh`].
pub(in crate::sync) struct CachedDocPlaceCheck<'a> {
    pub(in crate::sync) outgoing: OutgoingWrites,
    pub(in crate::sync) has_queued_edits: bool,
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) document_id: DocumentId<'a>,
}

/// Checks whether a cached document/attachment projection would hold unsent
/// work (only when not already held by a move and the doc has queued edits or
/// pending attachments), without mutating `document_typed_places`.
#[inline(never)]
pub(in crate::sync) fn cached_doc_place_needs_refresh<S: StoragePort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    check: &CachedDocPlaceCheck<'_>,
    places: &SignedProjectionPlaces<'_>,
) -> Result<bool, SyncError> {
    if outgoing_after_moves(
        check.outgoing,
        storage,
        check.app_kind,
        check.local_id,
        check.document_id.as_str(),
    )? != OutgoingWrites::Send
    {
        return Ok(false);
    }
    if !check.has_queued_edits
        && (check.app_kind == CONTAINER_METADATA_APP_KIND
            || list_pending_attachments(storage, check.local_id)?.is_empty())
    {
        return Ok(false);
    }
    cached_place_needs_refresh(exec, storage, check.app_kind, check.local_id, places)
}

/// Target note and container context for [`folder_for_new_note`].
pub(in crate::sync) struct NewNoteFolderTarget<'a> {
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) container_id: ContainerId<'a>,
    pub(in crate::sync) may_use_cache: bool,
    pub(in crate::sync) now_iso: &'a str,
}

/// The folder that a new note is created in, and whether it was read earlier. `None` if the
/// note has to wait. A folder read earlier can be out of date, so only a new read lets it wait.
pub(in crate::sync) fn folder_for_new_note<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    target: &NewNoteFolderTarget<'_>,
) -> Result<Option<(FolderForNewDocument, bool)>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let container_id = target.container_id.as_str();
    let mut cached = None;
    if target.may_use_cache {
        cached = exec
            .cached_container_projection(storage, container_id)?
            .cloned();
    }
    if let Some(folder) = &cached {
        let places = parse_signed_projection_places(folder, None)?;
        if cached_place_needs_refresh(exec, storage, target.app_kind, target.local_id, &places)? {
            cached = None;
        }
    }
    let is_cached = cached.is_some();
    let projection = if let Some(folder) = cached {
        folder
    } else {
        let served = fetch_and_verify_destination(
            exec,
            storage,
            client,
            held,
            container_id,
            target.now_iso,
        )?;
        let places = parse_signed_projection_places(&served, None)?;
        if waits_for_signed_place(exec, storage, target.app_kind, target.local_id, &places)? {
            return Ok(None);
        }
        served
    };
    let folder =
        target_for_new_document(exec, storage, client, rng, held, projection, target.now_iso)?;
    // Renewing an outdated key reads the folder again, and the note is encrypted for that.
    let places = parse_signed_projection_places(&folder.projection, None)?;
    let waits = waits_for_signed_place(exec, storage, target.app_kind, target.local_id, &places)?;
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
        places: &SignedProjectionPlaces<'_>,
    ) -> Result<bool, SyncError> {
        let app_kind = self.exec.default_app_kind.as_str();
        let Some(note) = find_document_by_server_id(self.storage, app_kind, document_id)? else {
            return Ok(false);
        };
        cached_place_needs_refresh(self.exec, self.storage, app_kind, &note.local_id, places)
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
        let before = parse_signed_projection_places(&parent_proj, Some(child_id))?;
        assert_child_place_is_known(self.exec, self.storage, child_id, &before)?;
        let folder = self.folder_for_wrapping(parent_proj, now_iso)?;
        let after = parse_signed_projection_places(&folder, Some(child_id))?;
        assert_child_place_is_known(self.exec, self.storage, child_id, &after)?;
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
        let before = parse_signed_projection_places(&projection, None)?;
        self.assert_place_is_known(document_id, &before)?;
        let folder = self.folder_for_wrapping(projection, now_iso)?;
        // Renewing an outdated key reads the folder again.
        let after = parse_signed_projection_places(&folder, None)?;
        self.assert_place_is_known(document_id, &after)?;
        Ok(folder)
    }

    fn assert_place_is_known(
        &mut self,
        document_id: &str,
        places: &SignedProjectionPlaces<'_>,
    ) -> Result<(), SyncError> {
        let app_kind = self.exec.default_app_kind.as_str();
        let Some(note) = find_document_by_server_id(self.storage, app_kind, document_id)? else {
            return Ok(());
        };
        if waits_for_signed_place(self.exec, self.storage, app_kind, &note.local_id, places)? {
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
            parse_signed_projection_places(&spoofed, None),
            Err(SyncError::Protocol(_))
        ));

        let honest = json!({
            "path": [{ "state": { "containerId": "plans", "directGrants": [] } }]
        });
        assert!(matches!(
            parse_signed_projection_places(&honest, Some("sub/root")),
            Err(SyncError::Protocol(_))
        ));
        let parsed = parse_signed_projection_places(&honest, Some("sub")).unwrap();
        assert_eq!(
            encode_signed_places_json(&parsed),
            r#"[["sub","sub/plans//",[]]]"#
        );
    }
}
