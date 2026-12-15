//! Founding-update replay and scratch-state history verification
//! (`documentFoundingUpdate.ts` and `documentHistoryComparison.ts`).

use std::collections::BTreeMap;

use loro::{ExportMode, IdSpan, LoroDoc, VersionVector};
use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::history::{get_history_checkpoint, list_history_tail_updates};
use zeroize::Zeroizing;

use crate::crdt::{
    EngineCrdtError, decode_base64, encode_version_vector, import_updates,
    list_version_vector_spans,
};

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
        tearleads_core::canonical::sort_stable_by(deps, |a, b| {
            a.as_str().unwrap_or("").cmp(b.as_str().unwrap_or(""))
        });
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
            tearleads_core::canonical::sort_stable_by(changes, |a, b| {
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
    tearleads_core::canonical::sort_stable_by_key(&mut spans, |s| s.peer);
    let cut = signed.export(ExportMode::updates_in_range(spans)).ok()?;
    let prefix = LoroDoc::new();
    import_updates(&prefix, &[cut]).ok()?;
    if prefix.oplog_vv() != *meet {
        return None;
    }
    canonical_history_identity(&prefix, meet).ok()
}

fn identity_at_meet(doc: &LoroDoc, doc_vv: &VersionVector, meet: &VersionVector) -> Option<String> {
    if meet == doc_vv {
        canonical_history_identity(doc, doc_vv).ok()
    } else {
        identity_of_cut(doc, meet)
    }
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

/// Summary of comparing a local [`LoroDoc`] against a reconstructed signed
/// [`LoroDoc`] on the meet of their operation logs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryComparisonOutcome {
    /// `true` when every shared operation ID matches identically in both docs.
    pub matches: bool,
    /// `true` when the signed history contains operations missing locally.
    pub server_ahead: bool,
    /// Head frontiers of the local document.
    pub local_frontiers: Vec<HistoryVersionEntry>,
    /// Head frontiers of the reconstructed signed document.
    pub signed_frontiers: Vec<HistoryVersionEntry>,
}

/// An accepted update of a raw history, as its verified header declares it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreditedHistoryUpdate {
    /// Server-recorded upload timestamp (unsigned).
    pub created_at: String,
    /// Base64 partial end version vector of the update.
    pub partial_end_version_vector: String,
    /// Base64 partial start version vector of the update.
    pub partial_start_version_vector: String,
    /// Writer-signed timestamp from the verified write header.
    pub signed_at: String,
    /// Server update identifier.
    pub update_id: String,
    /// Writer signing key fingerprint from the verified write header.
    pub writer_key_fingerprint: String,
    /// Writer user ID from the verified write header.
    pub writer_user_id: String,
}

/// One run of a peer's operations credited to the earliest accepted signed
/// upload that carried it (`DocumentHistoryVerifiedRange`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentHistoryVerifiedRange {
    /// Attribution authority kind (`"direct"`).
    pub authority_kind: &'static str,
    /// Server-recorded upload timestamp (unsigned).
    pub created_at: String,
    /// Exclusive end counter of the credited run.
    pub end_counter: i32,
    /// Decimal Loro peer identifier.
    pub peer_id: String,
    /// Writer-signed timestamp from the verified write header.
    pub signed_at: String,
    /// Inclusive start counter of the credited run.
    pub start_counter: i32,
    /// Server update identifier that first carried this run.
    pub update_id: String,
    /// Writer signing key fingerprint.
    pub writer_key_fingerprint: String,
    /// Writer user ID.
    pub writer_user_id: String,
}

fn uncovered_counter_spans(covered: &[(i32, i32)], span: (i32, i32)) -> Vec<(i32, i32)> {
    let mut gaps = Vec::new();
    let mut cursor = span.0;
    for &(held_start, held_end) in covered {
        if cursor >= span.1 || held_start >= span.1 {
            break;
        }
        if held_end <= cursor {
            continue;
        }
        if held_start > cursor {
            gaps.push((cursor, held_start));
        }
        cursor = held_end;
    }
    if cursor < span.1 {
        gaps.push((cursor, span.1));
    }
    gaps
}

fn cover_counter_span(covered: &[(i32, i32)], span: (i32, i32)) -> Vec<(i32, i32)> {
    let mut ordered = Vec::with_capacity(covered.len().saturating_add(1));
    ordered.extend_from_slice(covered);
    ordered.push(span);
    tearleads_core::canonical::sort_stable_by_key(&mut ordered, |&(start, _)| start);
    let mut merged: Vec<(i32, i32)> = Vec::with_capacity(ordered.len());
    for next in ordered {
        if let Some(last) = merged.last_mut()
            && next.0 <= last.1
        {
            last.1 = last.1.max(next.1);
        } else {
            merged.push(next);
        }
    }
    merged
}

/// Credits every operation of a raw history to the earliest accepted update
/// that carried it, returning ranges ordered numerically by peer ID, then by
/// start counter (`creditDocumentHistoryUpdates`).
///
/// # Errors
/// Returns [`EngineCrdtError`] if any update's version vectors fail to decode
/// or are inverted.
pub fn credit_document_history_updates(
    updates: &[CreditedHistoryUpdate],
) -> Result<Vec<DocumentHistoryVerifiedRange>, EngineCrdtError> {
    let mut covered_by_peer: BTreeMap<String, Vec<(i32, i32)>> = BTreeMap::new();
    let mut ranges = Vec::new();
    for update in updates {
        let spans = list_version_vector_spans(
            &update.partial_start_version_vector,
            &update.partial_end_version_vector,
        )?;
        for span in spans {
            let claim = (span.start_counter, span.end_counter);
            let covered = covered_by_peer
                .get(&span.peer_id)
                .map_or(&[][..], Vec::as_slice);
            for (start_counter, end_counter) in uncovered_counter_spans(covered, claim) {
                ranges.push(DocumentHistoryVerifiedRange {
                    authority_kind: "direct",
                    created_at: update.created_at.clone(),
                    end_counter,
                    peer_id: span.peer_id.clone(),
                    signed_at: update.signed_at.clone(),
                    start_counter,
                    update_id: update.update_id.clone(),
                    writer_key_fingerprint: update.writer_key_fingerprint.clone(),
                    writer_user_id: update.writer_user_id.clone(),
                });
            }
            let next_covered = cover_counter_span(covered, claim);
            let _ = covered_by_peer.insert(span.peer_id, next_covered);
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut ranges, |left, right| {
        left.peer_id
            .len()
            .cmp(&right.peer_id.len())
            .then_with(|| left.peer_id.cmp(&right.peer_id))
            .then_with(|| left.start_counter.cmp(&right.start_counter))
    });
    Ok(ranges)
}

/// Compares `local_doc` against `signed_doc` on the meet of their operation
/// logs without mutating either document (`compareDocumentHistories`).
#[must_use]
pub fn compare_local_and_signed_docs(
    local_doc: &LoroDoc,
    signed_doc: &LoroDoc,
) -> HistoryComparisonOutcome {
    let local_vv = local_doc.oplog_vv();
    let signed_vv = signed_doc.oplog_vv();
    let local_frontiers = doc_frontiers(local_doc);
    let signed_frontiers = doc_frontiers(signed_doc);
    let server_ahead = !local_vv.includes_vv(&signed_vv);
    let meet = meet_vv(&local_vv, &signed_vv);

    let matches = if meet.is_empty() {
        true
    } else {
        let local_id = identity_at_meet(local_doc, &local_vv, &meet);
        let signed_id = identity_at_meet(signed_doc, &signed_vv, &meet);
        local_id.is_some() && local_id == signed_id
    };

    HistoryComparisonOutcome {
        matches,
        server_ahead,
        local_frontiers,
        signed_frontiers,
    }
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
    let comparison = compare_local_and_signed_docs(local_doc, &signed);
    if comparison.matches {
        Ok(HistoryVerificationVerdict::Verified {
            local_frontiers: comparison.local_frontiers,
            signed_frontiers: comparison.signed_frontiers,
            server_ahead: comparison.server_ahead,
        })
    } else {
        let signed_viewer = Box::new(DocumentHistoryViewer::from_doc(signed)?);
        Ok(HistoryVerificationVerdict::Mismatch {
            local_frontiers: comparison.local_frontiers,
            signed_frontiers: comparison.signed_frontiers,
            server_ahead: comparison.server_ahead,
            signed_viewer,
        })
    }
}
