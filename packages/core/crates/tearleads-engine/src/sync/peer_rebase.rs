//! 409 peer-refusal rebase and relay planner (`PeerOwnership.tla`, matching
//! `packages/client-sdk/src/data/documents/shared/sync/peerRebase.ts` and
//! `peerRefusalRecovery.ts`).

use std::collections::BTreeMap;

use loro::{ID, LoroDoc, PeerID, VersionVector};
use zeroize::Zeroizing;

use crate::crdt::{
    decode_version_vector, encode_encoded_version_vector, encode_version_vector_counters,
    export_updates_since,
};

use super::SyncError;
use super::document_sync_wire::DocumentPeerFrontier;

/// Which 409 peer refusal rule triggered recovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerRefusalKind {
    /// Request extended a peer owned by another user (`document_sync_peer_owned`).
    PeerOwned,
    /// Request depended on an uncommitted op (`document_sync_dependency_uncommitted`).
    DependencyUncommitted,
}

/// Partial range of a queued update used to compute `unsent_start`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedRangeBounds {
    /// Start version vector of the queued update.
    pub partial_start_version_vector: String,
    /// End version vector of the queued update.
    pub partial_end_version_vector: String,
}

/// Planned recovery action for a `409` peer refusal (`PeerOwnership.tla`).
pub enum PeerRefusalRecovery {
    /// No refused peer extends past its frontier, or server regressed another user's peer.
    NothingToCut,
    /// Server lost committed history, but the queue already starts at or below the drop.
    NothingToRelay,
    /// Rebased unsent operations onto `new_peer`, preserving exact document content.
    Rebase {
        /// Version vector known to be committed on the server.
        committed_version: String,
        /// Forked document containing kept ops + net rebased ops on `new_peer`.
        fork: LoroDoc,
        /// Encoded Loro update blob carrying all unsent ops from `unsent_base`.
        update_bytes: Zeroizing<Vec<u8>>,
    },
    /// Server lost ops this device saw committed (e.g. post-purge recreate); relay them.
    Relay {
        /// Version vector known to be committed on the server.
        committed_version: String,
        /// Encoded Loro update blob replaying lost committed + unsent ops.
        update_bytes: Zeroizing<Vec<u8>>,
    },
}

impl std::fmt::Debug for PeerRefusalRecovery {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NothingToCut => write!(f, "NothingToCut"),
            Self::NothingToRelay => write!(f, "NothingToRelay"),
            Self::Rebase {
                committed_version,
                update_bytes,
                ..
            } => f
                .debug_struct("Rebase")
                .field("committed_version", committed_version)
                .field("update_len", &update_bytes.len())
                .finish(),
            Self::Relay {
                committed_version,
                update_bytes,
            } => f
                .debug_struct("Relay")
                .field("committed_version", committed_version)
                .field("update_len", &update_bytes.len())
                .finish(),
        }
    }
}

/// Plans recovery from a `409 document_sync_peer_owned` or
/// `409 document_sync_dependency_uncommitted` refusal (`peerRefusalRecovery.ts`).
///
/// Guarantees:
/// - Never cuts an operation known to be committed (returns an error if a forged
///   committed op depends on a cut op).
/// - Verifies `fork.get_deep_value() == live.get_deep_value()` after rebasing.
///
/// # Errors
/// Returns [`SyncError`] if `new_peer` already authored ops in `live`, if
/// causal closure would cut committed ops, or on Loro error.
pub fn plan_peer_refusal_recovery(
    live: &LoroDoc,
    new_peer: PeerID,
    refusal_kind: PeerRefusalKind,
    refusal_frontiers: &[DocumentPeerFrontier],
    committed_version: Option<&str>,
    pending_bases: &[Option<&str>],
    queued: &[QueuedRangeBounds],
) -> Result<PeerRefusalRecovery, SyncError> {
    if refusal_frontiers.is_empty() {
        return Ok(PeerRefusalRecovery::NothingToCut);
    }
    live.commit();
    let live_vv = vv_to_map(&live.oplog_vv());
    let unsent_start = compute_unsent_start(&live_vv, pending_bases, queued)?;
    let committed_map = vv_to_map(&decode_version_vector(committed_version)?);
    let known_committed = compute_known_committed(&live_vv, &committed_map, &unsent_start);

    let mut refused_map = BTreeMap::new();
    for f in refusal_frontiers {
        let peer: PeerID = f
            .peer_id
            .parse()
            .map_err(|_| SyncError::Protocol(format!("invalid peer id: {}", f.peer_id)))?;
        let _ = refused_map.insert(peer, f.committed_end_counter);
    }

    let mut regressed = BTreeMap::new();
    for (&peer, &frontier) in &refused_map {
        if frontier < known_committed.get(&peer).copied().unwrap_or(0) {
            let _ = regressed.insert(peer, frontier);
        }
    }
    if !regressed.is_empty() {
        return plan_relay_recovery(
            live,
            refusal_kind,
            unsent_start,
            &regressed,
            &known_committed,
        );
    }

    if live_vv.get(&new_peer).copied().unwrap_or(0) > 0 {
        return Err(SyncError::Protocol(
            "peer rebase target already writes this document".to_owned(),
        ));
    }

    let mut kept = live_vv.clone();
    for (&peer, &frontier) in &refused_map {
        if let Some(&end) = live_vv.get(&peer)
            && frontier < end
        {
            let _ = kept.insert(peer, frontier);
        }
    }
    close_causal_cut(live, &live_vv, &mut kept)?;

    for (&peer, &end) in &live_vv {
        let committed = refused_map
            .get(&peer)
            .copied()
            .unwrap_or_else(|| known_committed.get(&peer).copied().unwrap_or(0))
            .min(end);
        let kept_ctr = kept.get(&peer).copied().unwrap_or(0);
        if kept_ctr < committed {
            return Err(SyncError::Protocol(format!(
                "peer rebase would cut committed ops on peer {peer} ({kept_ctr} < {committed})"
            )));
        }
    }

    if live_vv
        .iter()
        .all(|(p, &end)| kept.get(p).copied().unwrap_or(0) == end)
    {
        return Ok(PeerRefusalRecovery::NothingToCut);
    }

    let kept_vv = map_to_vv(&kept);
    let kept_frontiers = live.vv_to_frontiers(&kept_vv);
    let fork = live
        .fork_at(&kept_frontiers)
        .map_err(|e| SyncError::Crdt(e.into()))?;
    fork.set_peer_id(new_peer)
        .map_err(|e| SyncError::Crdt(e.into()))?;
    let diff = live
        .diff(&kept_frontiers, &live.oplog_frontiers())
        .map_err(|e| SyncError::Crdt(e.into()))?;
    fork.apply_diff(diff)
        .map_err(|e| SyncError::Crdt(e.into()))?;
    fork.commit();

    if fork.get_deep_value() != live.get_deep_value() {
        return Err(SyncError::Protocol(
            "peer rebase produced a document whose content differs from live".to_owned(),
        ));
    }

    let mut unsent_base = BTreeMap::new();
    for (&peer, &kept_ctr) in &kept {
        let base = kept_ctr.min(unsent_start.get(&peer).copied().unwrap_or(0));
        if base > 0 {
            let _ = unsent_base.insert(peer, base);
        }
    }
    let base_b64 = encode_map_vv(&unsent_base)?;
    let update_bytes = export_updates_since(&fork, Some(&base_b64))?;
    if update_bytes.is_empty() {
        return Ok(PeerRefusalRecovery::NothingToCut);
    }
    Ok(PeerRefusalRecovery::Rebase {
        committed_version: encode_map_vv(&known_committed)?,
        fork,
        update_bytes: Zeroizing::new(update_bytes),
    })
}

fn plan_relay_recovery(
    live: &LoroDoc,
    refusal_kind: PeerRefusalKind,
    mut relay_start: BTreeMap<PeerID, i32>,
    regressed: &BTreeMap<PeerID, i32>,
    known_committed: &BTreeMap<PeerID, i32>,
) -> Result<PeerRefusalRecovery, SyncError> {
    if refusal_kind == PeerRefusalKind::PeerOwned {
        return Ok(PeerRefusalRecovery::NothingToCut);
    }
    let mut lowered = false;
    for (&peer, &frontier) in regressed {
        let cur = relay_start.get(&peer).copied().unwrap_or(0);
        if frontier < cur {
            let _ = relay_start.insert(peer, frontier);
            lowered = true;
        }
    }
    if !lowered {
        return Ok(PeerRefusalRecovery::NothingToRelay);
    }
    let start_b64 = encode_map_vv(&relay_start)?;
    let update_bytes = export_updates_since(live, Some(&start_b64))?;
    if update_bytes.is_empty() {
        return Ok(PeerRefusalRecovery::NothingToRelay);
    }
    Ok(PeerRefusalRecovery::Relay {
        committed_version: encode_map_vv(known_committed)?,
        update_bytes: Zeroizing::new(update_bytes),
    })
}

fn close_causal_cut(
    doc: &LoroDoc,
    live_vv: &BTreeMap<PeerID, i32>,
    kept: &mut BTreeMap<PeerID, i32>,
) -> Result<(), SyncError> {
    let mut smallest_lamport: Option<u32> = None;
    for (&peer, &end) in live_vv {
        let kept_ctr = kept.get(&peer).copied().unwrap_or(0);
        if kept_ctr >= end {
            continue;
        }
        let change = doc
            .get_change(ID::new(peer, kept_ctr))
            .ok_or_else(|| SyncError::Protocol("missing Loro change for cut op".to_owned()))?;
        let offset = u32::try_from(kept_ctr.saturating_sub(change.id.counter)).unwrap_or(0);
        let lamport = change.lamport.saturating_add(offset);
        smallest_lamport = Some(smallest_lamport.map_or(lamport, |s| s.min(lamport)));
    }
    let Some(min_lamport) = smallest_lamport else {
        return Ok(());
    };

    let mut above = Vec::new();
    for (&peer, &kept_ctr) in kept.iter() {
        let mut ctr = kept_ctr - 1;
        while ctr >= 0 {
            let Some(change) = doc.get_change(ID::new(peer, ctr)) else {
                break;
            };
            if change.lamport <= min_lamport {
                break;
            }
            let next_ctr = change.id.counter - 1;
            above.push(change);
            ctr = next_ctr;
        }
    }
    tearleads_core::canonical::sort_stable_by_key(&mut above, |c| c.lamport);

    for change in above {
        if change.id.counter >= kept.get(&change.id.peer).copied().unwrap_or(0) {
            continue;
        }
        let tainted = change
            .deps
            .iter()
            .any(|dep| dep.counter >= kept.get(&dep.peer).copied().unwrap_or(0));
        if tainted {
            let _ = kept.insert(change.id.peer, change.id.counter);
        }
    }
    Ok(())
}

fn compute_unsent_start(
    live_vv: &BTreeMap<PeerID, i32>,
    pending_bases: &[Option<&str>],
    queued: &[QueuedRangeBounds],
) -> Result<BTreeMap<PeerID, i32>, SyncError> {
    let mut start = live_vv.clone();
    for &encoded in pending_bases {
        let Some(enc) = encoded else {
            continue;
        };
        let base = vv_to_map(&decode_version_vector(Some(enc))?);
        let peers: Vec<PeerID> = start.keys().copied().collect();
        for peer in peers {
            let b = base.get(&peer).copied().unwrap_or(0);
            let cur = start.get(&peer).copied().unwrap_or(b);
            let _ = start.insert(peer, cur.min(b));
        }
    }
    for row in queued {
        let row_start = vv_to_map(&decode_version_vector(Some(
            &row.partial_start_version_vector,
        ))?);
        let row_end = vv_to_map(&decode_version_vector(Some(
            &row.partial_end_version_vector,
        ))?);
        for (peer, end) in row_end {
            let from = row_start.get(&peer).copied().unwrap_or(0);
            if end > from {
                let cur = start.get(&peer).copied().unwrap_or(from);
                let _ = start.insert(peer, cur.min(from));
            }
        }
    }
    Ok(start)
}

fn compute_known_committed(
    live_vv: &BTreeMap<PeerID, i32>,
    committed: &BTreeMap<PeerID, i32>,
    unsent_start: &BTreeMap<PeerID, i32>,
) -> BTreeMap<PeerID, i32> {
    let mut out = BTreeMap::new();
    for (&peer, &end) in live_vv {
        let c = committed
            .get(&peer)
            .copied()
            .unwrap_or(0)
            .max(unsent_start.get(&peer).copied().unwrap_or(0));
        let _ = out.insert(peer, end.min(c));
    }
    out
}

fn vv_to_map(vv: &VersionVector) -> BTreeMap<PeerID, i32> {
    tearleads_core::canonical::collect_btree_map(vv.iter().map(|(&p, &c)| (p, c)))
}

fn map_to_vv(map: &BTreeMap<PeerID, i32>) -> VersionVector {
    let mut vv = VersionVector::new();
    for (&p, &c) in map {
        if c > 0 {
            vv.insert(p, c);
        }
    }
    vv
}

fn encode_map_vv(map: &BTreeMap<PeerID, i32>) -> Result<String, SyncError> {
    let string_map: BTreeMap<String, i32> = tearleads_core::canonical::collect_btree_map(
        map.iter()
            .filter(|&(_, &c)| c > 0)
            .map(|(&p, &c)| (p.to_string(), c)),
    );
    if string_map.is_empty() {
        Ok(encode_encoded_version_vector(&VersionVector::new()))
    } else {
        Ok(encode_version_vector_counters(&string_map)?)
    }
}
