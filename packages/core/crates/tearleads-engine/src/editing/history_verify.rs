//! Founding-update replay and scratch-state history verification
//! (`documentFoundingUpdate.ts` and `documentHistoryComparison.ts`).

use loro::{ExportMode, IdSpan, LoroDoc, VersionVector};
use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::history::{get_history_checkpoint, list_history_tail_updates};
use zeroize::Zeroizing;

use crate::crdt::{EngineCrdtError, decode_base64, encode_version_vector, import_updates};

use super::error::EditingError;
use super::history::{DocumentHistoryViewer, HistoryVersionEntry, read_document_history_view};
use super::history_diff::DocumentHistoryView;

/// The first update of a document replayed alone in a scratch `LoroDoc`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentFoundingUpdate {
    /// Projected document content left by the founding update alone.
    pub content: DocumentHistoryView,
    /// Seed tag written by the founding update, if any.
    pub seed_tag: Option<String>,
    /// Verified writer user ID supplied by the caller, if known.
    pub writer_user_id: Option<String>,
}

/// Replays a single founding update blob alone in a fresh scratch [`LoroDoc`]
/// without touching any live session or SQLite state.
///
/// # Errors
/// Returns [`EditingError::Crdt`] if the blob is malformed or has unresolved dependencies.
pub fn read_founding_update(
    update_bytes: &[u8],
    writer_user_id: Option<String>,
) -> Result<DocumentFoundingUpdate, EditingError> {
    let scratch = LoroDoc::new();
    import_updates(&scratch, &[update_bytes])?;
    let content = read_document_history_view(&scratch);
    let seed_tag = content.seed_tag.clone();
    Ok(DocumentFoundingUpdate {
        content,
        seed_tag,
        writer_user_id,
    })
}

/// Reads the founding state of `(app_kind, local_id)` from durable local
/// storage: if uncompacted tail rows exist with no checkpoint, replays the
/// first tail row alone; otherwise replays stop `0` of [`DocumentHistoryViewer`].
///
/// # Errors
/// Returns [`EditingError`] on storage, base64, or CRDT replay error.
pub fn read_local_founding_update_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<DocumentFoundingUpdate>, EditingError> {
    let checkpoint = get_history_checkpoint(storage, app_kind, local_id)?;
    let tail_rows = list_history_tail_updates(storage, app_kind, local_id)?;
    if checkpoint.is_none()
        && let Some(first) = tail_rows.first()
    {
        let bytes = Zeroizing::new(decode_base64(&first.update_data)?);
        return Ok(Some(read_founding_update(&bytes, None)?));
    }
    let Some(mut viewer) = DocumentHistoryViewer::open_from_storage(storage, app_kind, local_id)?
    else {
        return Ok(None);
    };
    if viewer.stops().is_empty() {
        return Ok(None);
    }
    let content = viewer.view_at(0)?;
    let seed_tag = content.seed_tag.clone();
    Ok(Some(DocumentFoundingUpdate {
        content,
        seed_tag,
        writer_user_id: None,
    }))
}

/// Outcome of reconstructing and verifying an update sequence in a scratch doc.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScratchHistoryVerification {
    /// Base64 oplog version vector after replaying all updates.
    pub end_version_vector: String,
    /// Number of distinct timeline stops reconstructed.
    pub stop_count: usize,
    /// Final projected document view of the scratch reconstruction.
    pub view: DocumentHistoryView,
}

/// Verifies that a remote update sequence reconstructs cleanly in a fresh
/// scratch [`LoroDoc`] (validating blob checksums, rejecting obsolete
/// encodings, reused op IDs, and unresolved pending dependencies) without
/// mutating any active session or storage.
///
/// # Errors
/// Returns [`EditingError::Crdt`] or [`EditingError::HistoryDependencyCycle`].
pub fn verify_update_sequence_in_scratch<T: AsRef<[u8]>>(
    updates: &[T],
) -> Result<ScratchHistoryVerification, EditingError> {
    let scratch = LoroDoc::new();
    import_updates(&scratch, updates)?;
    let end_version_vector = encode_version_vector(&scratch);
    let view = read_document_history_view(&scratch);
    let viewer = DocumentHistoryViewer::from_doc(scratch)?;
    Ok(ScratchHistoryVerification {
        end_version_vector,
        stop_count: viewer.stops().len(),
        view,
    })
}

/// Verdict of comparing local durable history against a remote signed update
/// sequence inside a scratch document (`DocumentHistoryVerification`).
#[derive(Debug)]
pub enum HistoryVerificationVerdict {
    /// Every operation held by both local and signed histories matches identically.
    Verified {
        /// Head frontiers of the local document.
        local_frontiers: Vec<HistoryVersionEntry>,
        /// Head frontiers of the reconstructed signed document.
        signed_frontiers: Vec<HistoryVersionEntry>,
        /// `true` when the remote signed history contains ops missing locally.
        server_ahead: bool,
    },
    /// At least one shared operation differs; carries a detached viewer over
    /// the reconstructed signed history for inspection.
    Mismatch {
        /// Head frontiers of the local document.
        local_frontiers: Vec<HistoryVersionEntry>,
        /// Head frontiers of the reconstructed signed document.
        signed_frontiers: Vec<HistoryVersionEntry>,
        /// `true` when the remote signed history contains ops missing locally.
        server_ahead: bool,
        /// Detached timeline viewer over the signed reconstruction.
        signed_viewer: Box<DocumentHistoryViewer>,
    },
}

fn meet_vv(left: &VersionVector, right: &VersionVector) -> VersionVector {
    let mut meet = VersionVector::new();
    for (&peer, &l_cnt) in left.iter() {
        let r_cnt = right.get(&peer).copied().unwrap_or(0);
        let m = l_cnt.min(r_cnt);
        if m > 0 {
            meet.insert(peer, m);
        }
    }
    meet
}

fn canonicalize_change_value(change: &mut Value) {
    if let Some(obj) = change.as_object_mut()
        && let Some(deps) = obj.get_mut("deps").and_then(Value::as_array_mut)
    {
        deps.sort_by(|a, b| a.as_str().unwrap_or("").cmp(b.as_str().unwrap_or("")));
    }
}

fn canonical_history_identity(
    doc: &LoroDoc,
    end_vv: &VersionVector,
) -> Result<String, EditingError> {
    let schema = doc
        .export_json_updates_without_peer_compression(&VersionVector::new(), end_vv)
        .map_err(EngineCrdtError::from)?;
    let mut val = serde_json::to_value(&schema)
        .map_err(|err| EditingError::Crdt(EngineCrdtError::Loro(err.to_string())))?;
    // Omit `start_version` (depends on unrelated peers held by the exporter)
    // and sort change entries & per-change `deps` deterministically.
    if let Some(root) = val.as_object_mut() {
        let _ = root.remove("start_version");
        if let Some(changes) = root.get_mut("changes").and_then(Value::as_array_mut) {
            for change in changes.iter_mut() {
                canonicalize_change_value(change);
            }
            changes.sort_by(|a, b| {
                let a_id = a.get("id").and_then(Value::as_str).unwrap_or("");
                let b_id = b.get("id").and_then(Value::as_str).unwrap_or("");
                a_id.cmp(b_id)
            });
        }
    }
    serde_json::to_string(&val)
        .map_err(|err| EditingError::Crdt(EngineCrdtError::Loro(err.to_string())))
}

fn identity_of_cut(signed: &LoroDoc, meet: &VersionVector) -> Option<String> {
    let mut spans = Vec::new();
    for (&peer, &end) in meet.iter() {
        if end > 0 {
            spans.push(IdSpan::new(peer, 0, end));
        }
    }
    spans.sort_by_key(|s| s.peer);
    let cut = signed.export(ExportMode::updates_in_range(spans)).ok()?;
    let prefix = LoroDoc::new();
    import_updates(&prefix, &[cut]).ok()?;
    if prefix.oplog_vv() != *meet {
        return None;
    }
    canonical_history_identity(&prefix, meet).ok()
}

fn doc_frontiers(doc: &LoroDoc) -> Vec<HistoryVersionEntry> {
    doc.vv_to_frontiers(&doc.oplog_vv())
        .iter()
        .map(|id| HistoryVersionEntry {
            peer_id: id.peer,
            counter: id.counter,
        })
        .collect()
}

/// Compares `local_doc` against `remote_updates` replayed into a fresh scratch
/// [`LoroDoc`] on the meet of their operation logs, without mutating
/// `local_doc` (`compareDocumentHistories`).
///
/// # Errors
/// Returns [`EditingError::Crdt`] if `remote_updates` cannot be imported into
/// the scratch document.
pub fn verify_remote_history_against_local<T: AsRef<[u8]>>(
    local_doc: &LoroDoc,
    remote_updates: &[T],
) -> Result<HistoryVerificationVerdict, EditingError> {
    let signed = LoroDoc::new();
    import_updates(&signed, remote_updates)?;

    let local_vv = local_doc.oplog_vv();
    let signed_vv = signed.oplog_vv();
    let local_frontiers = doc_frontiers(local_doc);
    let signed_frontiers = doc_frontiers(&signed);
    let server_ahead = !local_vv.includes_vv(&signed_vv);
    let meet = meet_vv(&local_vv, &signed_vv);

    let matches = if meet.is_empty() {
        true
    } else if meet == local_vv {
        match (
            canonical_history_identity(local_doc, &local_vv),
            canonical_history_identity(&signed, &meet),
        ) {
            (Ok(l), Ok(r)) => l == r,
            _ => false,
        }
    } else {
        let signed_id = if meet == signed_vv {
            canonical_history_identity(&signed, &signed_vv).ok()
        } else {
            identity_of_cut(&signed, &meet)
        };
        let local_id = canonical_history_identity(local_doc, &meet).ok();
        signed_id.is_some() && signed_id == local_id
    };

    if matches {
        Ok(HistoryVerificationVerdict::Verified {
            local_frontiers,
            signed_frontiers,
            server_ahead,
        })
    } else {
        let signed_viewer = Box::new(DocumentHistoryViewer::from_doc(signed)?);
        Ok(HistoryVerificationVerdict::Mismatch {
            local_frontiers,
            signed_frontiers,
            server_ahead,
            signed_viewer,
        })
    }
}
