//! Best-effort queued local update coalescing before outgoing push
//! (mirroring `syncQueueMerge.ts` / `syncQueueMergePlan.ts` / `OutgoingQueueMerge.tla`).

use loro::{LoroDoc, VersionVector};
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, MergedHistoryUpdate,
    list_push_attempted_history_update_ids, list_queued_history_updates,
    replace_queued_history_updates,
};
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::crdt::{
    ImportBlobMode, decode_version_vector, encode_encoded_version_vector, export_updates_in_range,
    get_import_blob_metadata, version_vectors_equal,
};

use crate::sync::SyncError;
use crate::sync::documents::document_sync_wire::MAX_DOCUMENT_SYNC_REQUEST_BYTES;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;

const MAX_MERGED_DATA_CHARS: usize = MAX_DOCUMENT_SYNC_REQUEST_BYTES / 2;
const MAX_ROWS_PER_PASS: usize = 256;

type PeerCounterRange = (u64, (i32, i32));

struct MergeRun<'a> {
    data_chars: usize,
    members: Vec<&'a DocumentHistoryUpdate>,
    peers: Vec<PeerCounterRange>,
}

struct MergeGroup<'a> {
    members: Vec<&'a DocumentHistoryUpdate>,
    peers: Vec<PeerCounterRange>,
}

fn peer_range_get(ranges: &[PeerCounterRange], peer: u64) -> Option<(i32, i32)> {
    ranges.iter().find(|&&(p, _)| p == peer).map(|&(_, r)| r)
}

fn row_peer_ranges(start_vv: &str, end_vv: &str) -> Option<Vec<PeerCounterRange>> {
    let start = decode_version_vector(Some(start_vv)).ok()?;
    let end = decode_version_vector(Some(end_vv)).ok()?;
    let mut ranges = Vec::new();
    for (&peer, &e) in end.iter() {
        let s = start.get(&peer).copied().unwrap_or(0);
        if e > s {
            ranges.push((peer, (s, e)));
        }
    }
    Some(ranges)
}

fn ranges_connect(run: &[PeerCounterRange], row: &[PeerCounterRange]) -> bool {
    for &(peer, (rs, re)) in row {
        if let Some((cs, ce)) = peer_range_get(run, peer)
            && (rs > ce || re < cs)
        {
            return false;
        }
    }
    true
}

fn extend_run<'a>(
    run: &mut MergeRun<'a>,
    row: &'a DocumentHistoryUpdate,
    ranges: &[PeerCounterRange],
) {
    run.members.push(row);
    run.data_chars = run.data_chars.saturating_add(row.update_data.len());
    for &(peer, (rs, re)) in ranges {
        if let Some((_, (cs, ce))) = run.peers.iter_mut().find(|(p, _)| *p == peer) {
            *cs = (*cs).min(rs);
            *ce = (*ce).max(re);
        } else {
            run.peers.push((peer, (rs, re)));
        }
    }
}

fn close_run<'a>(slot: &mut Option<MergeRun<'a>>, out: &mut Vec<MergeGroup<'a>>) {
    if let Some(finished) = slot.take()
        && finished.members.len() >= 2
    {
        out.push(MergeGroup {
            members: finished.members,
            peers: finished.peers,
        });
    }
}

fn collect_merge_groups<'a>(
    queued: &'a [DocumentHistoryUpdate],
    push_attempted: &StringSet,
) -> Vec<MergeGroup<'a>> {
    let mut groups = Vec::new();
    let mut run: Option<MergeRun<'a>> = None;

    for row in queued.iter().take(MAX_ROWS_PER_PASS) {
        // Keep seeded initial/addition/owner-merge rows distinct from each
        // other and from user edits until adopted-seed reconciliation finishes.
        if crate::seed::deterministic::SeedProvenance::is_seed_update(&row.id) {
            close_run(&mut run, &mut groups);
            continue;
        }
        let HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(partial),
            ..
        } = &row.state
        else {
            close_run(&mut run, &mut groups);
            continue;
        };
        // Never coalesce a row already transmitted to the server: if the ack
        // was lost, preserving its `update_id` lets `409` recovery pull its
        // original `(signed_at, server_created_at)` instead of overwriting it.
        if push_attempted.contains(update_id.as_str()) {
            close_run(&mut run, &mut groups);
            continue;
        }
        if row.update_data.len() > MAX_MERGED_DATA_CHARS {
            close_run(&mut run, &mut groups);
            continue;
        }
        let Some(ranges) =
            row_peer_ranges(&partial.start_version_vector, &partial.end_version_vector)
        else {
            close_run(&mut run, &mut groups);
            continue;
        };
        if ranges.is_empty() {
            close_run(&mut run, &mut groups);
            continue;
        }
        let can_extend = run.as_ref().is_some_and(|r| {
            r.data_chars.saturating_add(row.update_data.len()) <= MAX_MERGED_DATA_CHARS
                && ranges_connect(&r.peers, &ranges)
        });
        if run.is_some() && !can_extend {
            close_run(&mut run, &mut groups);
        }
        let target = run.get_or_insert_with(|| MergeRun {
            data_chars: 0,
            members: Vec::new(),
            peers: Vec::new(),
        });
        extend_run(target, row, &ranges);
    }
    close_run(&mut run, &mut groups);
    groups
}

fn merge_single_group<S, R>(
    storage: &mut S,
    rng: &mut R,
    doc: &LoroDoc,
    app_kind: &str,
    local_id: &str,
    group: &MergeGroup<'_>,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut member_ids = Vec::with_capacity(group.members.len());
    let mut max_rekey = 0_i64;
    for row in &group.members {
        if let HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(_),
            rekey_count,
        } = &row.state
        {
            member_ids.push(update_id.clone());
            max_rekey = max_rekey.max(*rekey_count);
        }
    }
    if member_ids.len() < 2 {
        return Ok(false);
    }
    let mut start_vec = VersionVector::new();
    let mut end_vec = VersionVector::new();
    for &(peer, (s, e)) in &group.peers {
        if s > 0 {
            start_vec.insert(peer, s);
        }
        if e > 0 {
            end_vec.insert(peer, e);
        }
    }
    let start_vv = encode_encoded_version_vector(&start_vec);
    let end_vv = encode_encoded_version_vector(&end_vec);
    let Ok(Some(blob)) = export_updates_in_range(doc, &start_vv, &end_vv) else {
        return Ok(false);
    };
    let Ok(meta) = get_import_blob_metadata(&blob) else {
        return Ok(false);
    };
    if meta.mode != ImportBlobMode::Update
        || !version_vectors_equal(Some(&meta.partial_start_version_vector), Some(&start_vv))
            .unwrap_or(false)
        || !version_vectors_equal(Some(&meta.partial_end_version_vector), Some(&end_vv))
            .unwrap_or(false)
    {
        return Ok(false);
    }
    let encoded = encode_canonical_base64(&blob);
    if encoded.len() > MAX_MERGED_DATA_CHARS {
        return Ok(false);
    }
    let new_update_id = random_uuid_v4(rng)?;
    Ok(replace_queued_history_updates(
        storage,
        app_kind,
        local_id,
        &member_ids,
        &MergedHistoryUpdate {
            rekey_count: max_rekey,
            new_update_id: &new_update_id,
            merged_update_data: &encoded,
            partial_start_vv: &meta.partial_start_version_vector,
            partial_end_vv: &meta.partial_end_version_vector,
        },
    )?)
}

/// Merges maximal consecutive runs of `'local'` queued updates whose per-peer
/// ranges connect and stay within `MAX_DOCUMENT_SYNC_REQUEST_BYTES / 2` into
/// one Loro update per run before pushing. Best-effort: returns the refreshed
/// queue when any run merged, or the original rows otherwise.
pub(in crate::sync) fn coalesce_queued_local_updates<S, R>(
    storage: &mut S,
    rng: &mut R,
    app_kind: &str,
    local_id: &str,
    doc_peer_id: u64,
    queued: Vec<DocumentHistoryUpdate>,
) -> Result<Vec<DocumentHistoryUpdate>, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    if queued.len() < 2 {
        return Ok(queued);
    }
    let Ok(recon) = reconstruct_document_from_storage(storage, app_kind, local_id, doc_peer_id)
    else {
        return Ok(queued);
    };

    let push_attempted = list_push_attempted_history_update_ids(storage, app_kind, local_id)?;
    let groups = collect_merge_groups(&queued, &push_attempted);
    if groups.is_empty() {
        return Ok(queued);
    }

    let mut merged_any = false;
    for group in &groups {
        if merge_single_group(storage, rng, &recon.doc, app_kind, local_id, group)? {
            merged_any = true;
        }
    }

    if merged_any {
        Ok(list_queued_history_updates(storage, app_kind, local_id)?)
    } else {
        Ok(queued)
    }
}
