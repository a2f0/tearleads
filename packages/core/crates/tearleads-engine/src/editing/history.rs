//! Document history timeline replay (`DocumentHistoryViewer`) over
//! [`loro::LoroDoc`].
//!
//! Mirrors `packages/loro/src/historyTimeline.ts` and
//! `packages/client-sdk/src/workflows/documents/history/documentHistory.ts`.

use std::cmp::{Ordering, Reverse};
use std::collections::BinaryHeap;
use std::ops::ControlFlow;

use loro::{ChangeMeta, Frontiers, ID, LoroDoc, PeerID, VersionVector};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::history::{get_history_checkpoint, list_history_tail_updates};
use zeroize::Zeroizing;

use crate::crdt::document_shape::{list_document_attachments, list_document_rows, read_seed_tag};
use crate::crdt::{EngineCrdtError, decode_base64, import_snapshot, import_updates};
use crate::projectors::project_loro_document_with_rows;

use super::error::EditingError;
use super::history_diff::{
    DocumentHistoryChange, DocumentHistoryView, compare_document_history_views,
};
use super::session_types::read_stored_document_icon;

const VIEW_CACHE_SIZE: usize = 8;

/// One step of a document's history: a single change by a single peer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentHistoryStop {
    /// Zero-based position in the timeline, oldest first.
    pub index: usize,
    /// Loro peer that authored the change.
    pub peer_id: PeerID,
    /// Counter of the change's first operation.
    pub start_counter: i32,
    /// One past the counter of the change's last operation.
    pub end_counter: i32,
    /// Lamport timestamp of the change's first operation.
    pub lamport: u32,
    /// Unix seconds the writer recorded, or `None` when none was stamped.
    pub timestamp: Option<i64>,
    /// Unix milliseconds (`timestamp * 1000`), matching TS `DocumentHistoryStop.committedAt`.
    pub committed_at_ms: Option<i64>,
}

/// One frontier entry of a document version (`HistoryVersionEntry`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct HistoryVersionEntry {
    /// Loro peer identifier.
    pub peer_id: PeerID,
    /// Operation counter at this frontier head.
    pub counter: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopOrderMode {
    RecordedTime,
    Lamport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct HeapKey {
    time_or_zero: i64,
    lamport: u32,
    peer_id: PeerID,
    start_counter: i32,
    node_index: usize,
}

impl Ord for HeapKey {
    fn cmp(&self, other: &Self) -> Ordering {
        self.time_or_zero
            .cmp(&other.time_or_zero)
            .then_with(|| self.lamport.cmp(&other.lamport))
            .then_with(|| self.peer_id.cmp(&other.peer_id))
            .then_with(|| self.start_counter.cmp(&other.start_counter))
            .then_with(|| self.node_index.cmp(&other.node_index))
    }
}

impl PartialOrd for HeapKey {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

struct TimelineNode {
    stop: DocumentHistoryStop,
    dependents: Vec<usize>,
    unmet_dependencies: usize,
}

fn collect_all_changes(doc: &LoroDoc) -> Result<Vec<(PeerID, Vec<ChangeMeta>)>, EditingError> {
    let frontiers = doc.oplog_frontiers();
    if frontiers.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<ID> = frontiers.iter().collect();
    let mut all: Vec<ChangeMeta> = Vec::new();
    doc.travel_change_ancestors(&ids, &mut |meta| {
        all.push(meta);
        ControlFlow::Continue(())
    })
    .map_err(|err| EditingError::Crdt(EngineCrdtError::Loro(err.to_string())))?;
    tearleads_core::canonical::sort_stable_by_key(&mut all, |c| (c.id.peer, c.id.counter));
    let mut by_peer: Vec<(PeerID, Vec<ChangeMeta>)> = Vec::new();
    for meta in all {
        if let Some((last_peer, list)) = by_peer.last_mut()
            && *last_peer == meta.id.peer
        {
            if list
                .last()
                .is_some_and(|prev| prev.id.counter == meta.id.counter)
            {
                continue;
            }
            list.push(meta);
        } else {
            by_peer.push((meta.id.peer, vec![meta]));
        }
    }
    Ok(by_peer)
}

fn find_change_node(peer_nodes: &[(usize, i32, i32)], counter: i32) -> Option<usize> {
    let mut low = 0_usize;
    let mut high = peer_nodes.len();
    while low < high {
        let mid = low + (high - low) / 2;
        let &(node_idx, start, end) = peer_nodes.get(mid)?;
        if counter < start {
            high = mid;
        } else if counter >= end {
            low = mid + 1;
        } else {
            return Some(node_idx);
        }
    }
    None
}

type PeerNodeMap = Vec<(PeerID, Vec<(usize, i32, i32)>)>;

fn build_timeline_graph(
    changes_by_peer: Vec<(PeerID, Vec<ChangeMeta>)>,
) -> (Vec<TimelineNode>, Vec<Frontiers>, PeerNodeMap) {
    let mut nodes: Vec<TimelineNode> = Vec::new();
    let mut declared_deps: Vec<Frontiers> = Vec::new();
    let mut peer_index: PeerNodeMap = Vec::with_capacity(changes_by_peer.len());
    for (peer_id, changes) in changes_by_peer {
        let mut pnodes = Vec::with_capacity(changes.len());
        for change in changes {
            let start_counter = change.id.counter;
            let len_i32 = i32::try_from(change.len).unwrap_or(i32::MAX);
            let end_counter = start_counter.saturating_add(len_i32);
            let timestamp = (change.timestamp > 0).then_some(change.timestamp);
            let node_idx = nodes.len();
            pnodes.push((node_idx, start_counter, end_counter));
            nodes.push(TimelineNode {
                stop: DocumentHistoryStop {
                    index: 0,
                    peer_id,
                    start_counter,
                    end_counter,
                    lamport: change.lamport,
                    timestamp,
                    committed_at_ms: timestamp.map(|secs| secs.saturating_mul(1_000)),
                },
                dependents: Vec::new(),
                unmet_dependencies: 0,
            });
            declared_deps.push(change.deps);
        }
        peer_index.push((peer_id, pnodes));
    }
    (nodes, declared_deps, peer_index)
}

fn link_timeline_dependencies(
    nodes: &mut [TimelineNode],
    declared_deps: &[Frontiers],
    peer_index: &PeerNodeMap,
) {
    for (_, pnodes) in peer_index {
        for (pos, &(node_idx, _, _)) in pnodes.iter().enumerate() {
            let mut deps: Vec<usize> = Vec::new();
            if pos > 0
                && let Some(&(prev_idx, _, _)) = pnodes.get(pos - 1)
            {
                deps.push(prev_idx);
            }
            if let Some(frontiers) = declared_deps.get(node_idx) {
                for dep_id in frontiers.iter() {
                    if let Ok(pidx) = peer_index.binary_search_by_key(&dep_id.peer, |&(p, _)| p)
                        && let Some((_, holder_list)) = peer_index.get(pidx)
                        && let Some(holder_idx) = find_change_node(holder_list, dep_id.counter)
                        && holder_idx != node_idx
                        && !deps.contains(&holder_idx)
                    {
                        deps.push(holder_idx);
                    }
                }
            }
            if let Some(node) = nodes.get_mut(node_idx) {
                node.unmet_dependencies = deps.len();
            }
            for dep_idx in deps {
                if let Some(dep_node) = nodes.get_mut(dep_idx) {
                    dep_node.dependents.push(node_idx);
                }
            }
        }
    }
}

fn order_stops_with_mode(
    doc: &LoroDoc,
    mode: StopOrderMode,
) -> Result<Vec<DocumentHistoryStop>, EditingError> {
    let changes_by_peer = collect_all_changes(doc)?;
    let (mut nodes, declared_deps, peer_index) = build_timeline_graph(changes_by_peer);
    link_timeline_dependencies(&mut nodes, &declared_deps, &peer_index);

    let make_key = |node_index: usize, stop: &DocumentHistoryStop| HeapKey {
        time_or_zero: match mode {
            StopOrderMode::RecordedTime => stop.timestamp.unwrap_or(0),
            StopOrderMode::Lamport => 0,
        },
        lamport: stop.lamport,
        peer_id: stop.peer_id,
        start_counter: stop.start_counter,
        node_index,
    };

    let mut ready: BinaryHeap<Reverse<HeapKey>> = BinaryHeap::new();
    for (idx, node) in nodes.iter().enumerate() {
        if node.unmet_dependencies == 0 {
            ready.push(Reverse(make_key(idx, &node.stop)));
        }
    }

    let mut ordered = Vec::with_capacity(nodes.len());
    while let Some(Reverse(key)) = ready.pop() {
        let Some(node) = nodes.get(key.node_index) else {
            continue;
        };
        let mut stop = node.stop.clone();
        stop.index = ordered.len();
        ordered.push(stop);
        let dependents = node.dependents.clone();
        for dep_idx in dependents {
            if let Some(dep_node) = nodes.get_mut(dep_idx) {
                dep_node.unmet_dependencies = dep_node.unmet_dependencies.saturating_sub(1);
                if dep_node.unmet_dependencies == 0 {
                    ready.push(Reverse(make_key(dep_idx, &dep_node.stop)));
                }
            }
        }
    }

    if ordered.len() != nodes.len() {
        return Err(EditingError::HistoryDependencyCycle);
    }
    Ok(ordered)
}

/// Enumerates every change in `doc` ordered by recorded timestamp, then
/// Lamport time, then peer ID, respecting causal dependencies so every prefix
/// is a valid document version (`orderHistoryStops`).
///
/// # Errors
/// Returns [`EditingError::Crdt`] or [`EditingError::HistoryDependencyCycle`].
pub fn order_history_stops(doc: &LoroDoc) -> Result<Vec<DocumentHistoryStop>, EditingError> {
    order_stops_with_mode(doc, StopOrderMode::RecordedTime)
}

/// Enumerates every change in `doc` ordered deterministically by Lamport time,
/// then peer ID, independent of writer clocks (`orderHistoryStopsByLamport`).
///
/// # Errors
/// Returns [`EditingError::Crdt`] or [`EditingError::HistoryDependencyCycle`].
pub fn order_history_stops_by_lamport(
    doc: &LoroDoc,
) -> Result<Vec<DocumentHistoryStop>, EditingError> {
    order_stops_with_mode(doc, StopOrderMode::Lamport)
}

/// Projects the current checked-out state of `doc` into a [`DocumentHistoryView`].
#[must_use]
pub fn read_document_history_view(doc: &LoroDoc) -> DocumentHistoryView {
    let rows = list_document_rows(doc);
    let projected = project_loro_document_with_rows(doc, &rows);
    DocumentHistoryView {
        document_kind: projected.document_kind,
        title: projected.title,
        icon: read_stored_document_icon(doc),
        seed_tag: read_seed_tag(doc),
        text: projected.text,
        structured_fields: projected.structured_fields,
        rows,
        attachments: list_document_attachments(doc),
        field_validation_issues: projected.field_validation_issues,
    }
}

/// Read-only timeline replay viewer over a scratch [`LoroDoc`].
///
/// Always detached so it never authors ops or mutates live editing sessions.
pub struct DocumentHistoryViewer {
    doc: LoroDoc,
    stops: Vec<DocumentHistoryStop>,
    cursor_index: isize,
    cursor_vv: VersionVector,
    cache_views: Vec<(isize, DocumentHistoryView)>,
}

impl std::fmt::Debug for DocumentHistoryViewer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DocumentHistoryViewer")
            .field("stop_count", &self.stops.len())
            .field("cursor_index", &self.cursor_index)
            .finish_non_exhaustive()
    }
}

impl DocumentHistoryViewer {
    /// Opens a read-only viewer taking ownership of a scratch `LoroDoc`.
    ///
    /// # Errors
    /// Returns [`EditingError`] if enumerating history stops fails.
    pub fn from_doc(doc: LoroDoc) -> Result<Self, EditingError> {
        doc.commit();
        doc.detach();
        let stops = order_history_stops(&doc)?;
        Ok(Self {
            doc,
            stops,
            cursor_index: -1,
            cursor_vv: VersionVector::new(),
            cache_views: Vec::with_capacity(VIEW_CACHE_SIZE + 1),
        })
    }

    /// Opens a read-only viewer over a Loro snapshot blob (empty bytes produce
    /// an empty timeline with zero stops).
    ///
    /// # Errors
    /// Returns [`EditingError`] on CRDT import or timeline-ordering failure.
    pub fn open_from_snapshot_bytes(bytes: &[u8]) -> Result<Self, EditingError> {
        let doc = LoroDoc::new();
        if !bytes.is_empty() {
            import_snapshot(&doc, bytes)?;
        }
        Self::from_doc(doc)
    }

    /// Opens a read-only replay of `(app_kind, local_id)` from durable SQLite
    /// checkpoint + tail rows into a fresh scratch `LoroDoc`. Returns `Ok(None)`
    /// when neither checkpoint nor replayable tail rows exist yet.
    ///
    /// # Errors
    /// Returns [`EditingError`] on storage, base64, or CRDT import failure.
    pub fn open_from_storage<S: StoragePort + ?Sized>(
        storage: &mut S,
        app_kind: &str,
        local_id: &str,
    ) -> Result<Option<Self>, EditingError> {
        let checkpoint = get_history_checkpoint(storage, app_kind, local_id)?;
        let tail_rows = list_history_tail_updates(storage, app_kind, local_id)?;
        if checkpoint.is_none() && tail_rows.is_empty() {
            return Ok(None);
        }
        let doc = LoroDoc::new();
        if let Some(ref cp) = checkpoint
            && !cp.snapshot.is_empty()
        {
            let bytes = Zeroizing::new(decode_base64(&cp.snapshot)?);
            import_snapshot(&doc, &bytes)?;
        }
        if !tail_rows.is_empty() {
            let mut decoded = Vec::with_capacity(tail_rows.len());
            for row in &tail_rows {
                decoded.push(Zeroizing::new(decode_base64(&row.update_data)?));
            }
            import_updates(&doc, &decoded)?;
        }
        Ok(Some(Self::from_doc(doc)?))
    }

    /// Returns all ordered history stops, oldest first.
    #[must_use]
    pub fn stops(&self) -> &[DocumentHistoryStop] {
        &self.stops
    }

    /// Borrows the detached scratch [`LoroDoc`] at its most recently checked-out stop.
    #[must_use]
    pub const fn doc(&self) -> &LoroDoc {
        &self.doc
    }

    fn validate_index(&self, index: isize, min_allowed: isize) -> Result<(), EditingError> {
        let total = self.stops.len();
        let max_valid = isize::try_from(total).unwrap_or(isize::MAX) - 1;
        if index < min_allowed || index > max_valid {
            return Err(EditingError::HistoryStopOutOfRange { index, total });
        }
        Ok(())
    }

    fn frontiers_at(&mut self, index: isize) -> Result<Frontiers, EditingError> {
        self.validate_index(index, -1)?;
        if index < self.cursor_index {
            self.cursor_index = -1;
            self.cursor_vv = VersionVector::new();
        }
        while self.cursor_index < index {
            self.cursor_index += 1;
            if let Ok(idx) = usize::try_from(self.cursor_index)
                && let Some(stop) = self.stops.get(idx)
            {
                self.cursor_vv.insert(stop.peer_id, stop.end_counter);
            }
        }
        Ok(self.doc.vv_to_frontiers(&self.cursor_vv))
    }

    /// Returns the frontier entries heading the document after `stops[0..=index]`
    /// (`-1` returns the empty frontier before the first change).
    ///
    /// # Errors
    /// Returns [`EditingError::HistoryStopOutOfRange`] when `index` is out of bounds.
    pub fn version_at(&mut self, index: isize) -> Result<Vec<HistoryVersionEntry>, EditingError> {
        let frontiers = self.frontiers_at(index)?;
        Ok(frontiers
            .iter()
            .map(|id| HistoryVersionEntry {
                peer_id: id.peer,
                counter: id.counter,
            })
            .collect())
    }

    /// Replays and projects the document at `stops[0..=index]` (`-1` is the empty
    /// document before the first change), keeping an 8-entry LRU view cache.
    ///
    /// # Errors
    /// Returns [`EditingError::HistoryStopOutOfRange`] or [`EditingError::Crdt`].
    pub fn view_at(&mut self, index: isize) -> Result<DocumentHistoryView, EditingError> {
        self.validate_index(index, -1)?;
        if let Some(pos) = self.cache_views.iter().position(|(k, _)| *k == index) {
            let entry = self.cache_views.remove(pos);
            let cached = entry.1.clone();
            self.cache_views.push(entry);
            return Ok(cached);
        }
        let frontiers = self.frontiers_at(index)?;
        self.doc
            .checkout(&frontiers)
            .map_err(EngineCrdtError::from)?;
        self.doc.detach();
        let view = read_document_history_view(&self.doc);
        self.cache_views.push((index, view.clone()));
        while self.cache_views.len() > VIEW_CACHE_SIZE {
            let _ = self.cache_views.remove(0);
        }
        Ok(view)
    }

    /// Computes what `stops[index]` changed compared with `stops[index - 1]`
    /// (comparing against the empty `-1` document when `index == 0`).
    ///
    /// # Errors
    /// Returns [`EditingError::HistoryStopOutOfRange`] or [`EditingError::Crdt`].
    pub fn diff_at(&mut self, index: usize) -> Result<DocumentHistoryChange, EditingError> {
        let idx = isize::try_from(index).unwrap_or(isize::MAX);
        self.validate_index(idx, 0)?;
        let before = self.view_at(idx - 1)?;
        let after = self.view_at(idx)?;
        Ok(compare_document_history_views(&before, &after))
    }

    /// Checks out `stops[0..=index]` on the detached scratch [`LoroDoc`] and
    /// returns a read-only reference (e.g., for blame/attribution inspection).
    ///
    /// # Errors
    /// Returns [`EditingError::HistoryStopOutOfRange`] or [`EditingError::Crdt`].
    pub fn checkout_at(&mut self, index: isize) -> Result<&LoroDoc, EditingError> {
        self.validate_index(index, -1)?;
        let frontiers = self.frontiers_at(index)?;
        self.doc
            .checkout(&frontiers)
            .map_err(EngineCrdtError::from)?;
        self.doc.detach();
        Ok(&self.doc)
    }
}
