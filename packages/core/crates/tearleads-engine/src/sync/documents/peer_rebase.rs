//! 409 peer-refusal rebase and relay planner (`PeerOwnership.tla`, matching
//! `packages/client-sdk/src/data/documents/shared/sync/peerRebase.ts` and
//! `peerRefusalRecovery.ts`).

use loro::{ID, LoroDoc, LoroValue, PeerID, VersionVector};
use tearleads_core::keying::document::peer_claim::is_peer_claim_metadata_key;
use zeroize::Zeroizing;

use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
use crate::crdt::{
    carry_edits, decode_version_vector, encode_encoded_version_vector, export_updates_since,
};

use crate::sync::SyncError;
use crate::sync::documents::document_sync_wire::DocumentPeerFrontier;
use crate::sync::documents::peer_claim::{RebasePeerClaim, ensure_peer_claim_in_doc_with_hedge};
pub(in crate::sync) use crate::sync::documents::record_writer::split_recovery_and_live_peers;

/// Which 409 peer refusal rule triggered recovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerRefusalKind {
    /// Request extended a peer owned by another device (`document_sync_peer_owned`).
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
    /// No refused peer extends past its frontier, or server regressed another device's peer.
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

/// Committed and unsent version bounds supplied to [`plan_peer_refusal_recovery_with_claim`].
#[derive(Debug, Clone, Copy)]
pub struct PeerRefusalBounds<'a> {
    /// Known server-committed version vector, if any.
    pub committed_version: Option<&'a str>,
    /// Pending base version vectors covering in-flight edits.
    pub pending_bases: &'a [Option<&'a str>],
    /// Partial counter ranges of queued local updates.
    pub queued: &'a [QueuedRangeBounds],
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
    plan_peer_refusal_recovery_with_claim(
        live,
        new_peer,
        refusal_kind,
        refusal_frontiers,
        &PeerRefusalBounds {
            committed_version,
            pending_bases,
            queued,
        },
        None,
    )
}

/// Plans recovery from a `409` peer refusal, optionally embedding a newly
/// signed [`super::peer_claim::RebasePeerClaim`] for `new_peer` on `Rebase`
/// before committing the forked document.
///
/// # Errors
/// Returns [`SyncError`] if `new_peer` already authored ops in `live`, if
/// causal closure would cut committed ops, or on Loro/signing error.
pub fn plan_peer_refusal_recovery_with_claim(
    live: &LoroDoc,
    new_peer: PeerID,
    refusal_kind: PeerRefusalKind,
    refusal_frontiers: &[DocumentPeerFrontier],
    bounds: &PeerRefusalBounds<'_>,
    rebase_claim: Option<RebasePeerClaim<'_>>,
) -> Result<PeerRefusalRecovery, SyncError> {
    if refusal_frontiers.is_empty() {
        return Ok(PeerRefusalRecovery::NothingToCut);
    }
    live.commit();
    let live_vv = vv_to_map(&live.oplog_vv());
    let unsent_start = compute_unsent_start(&live_vv, bounds.pending_bases, bounds.queued)?;
    let committed_map = vv_to_map(&decode_version_vector(bounds.committed_version)?);
    let known_committed = compute_known_committed(&live_vv, &committed_map, &unsent_start);

    let mut refused_map: PeerCounterList = Vec::new();
    for f in refusal_frontiers {
        let peer: PeerID = f
            .peer_id
            .parse()
            .map_err(|_| SyncError::Protocol(format!("invalid peer id: {}", f.peer_id)))?;
        vv_set(&mut refused_map, peer, f.committed_end_counter);
    }

    let mut regressed: PeerCounterList = Vec::new();
    for &(peer, frontier) in &refused_map {
        if frontier < vv_get(&known_committed, peer) {
            vv_set(&mut regressed, peer, frontier);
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

    if vv_get(&live_vv, new_peer) > 0 {
        return Err(SyncError::protocol(
            "peer rebase target already writes this document",
        ));
    }

    let mut kept = live_vv.clone();
    for &(peer, frontier) in &refused_map {
        if let Some(end) = vv_find(&live_vv, peer)
            && frontier < end
        {
            vv_set(&mut kept, peer, frontier);
        }
    }
    close_causal_cut(live, &live_vv, &mut kept)?;

    for &(peer, end) in &live_vv {
        let committed = vv_find(&refused_map, peer)
            .unwrap_or_else(|| vv_get(&known_committed, peer))
            .min(end);
        let kept_ctr = vv_get(&kept, peer);
        if kept_ctr < committed {
            return Err(SyncError::Protocol(format!(
                "peer rebase would cut committed ops on peer {peer} ({kept_ctr} < {committed})"
            )));
        }
    }

    if live_vv.iter().all(|&(p, end)| vv_get(&kept, p) == end) {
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
    carry_edits(&fork, &diff)?;
    finalize_rebased_fork(
        live,
        fork,
        new_peer,
        &kept,
        &unsent_start,
        &known_committed,
        rebase_claim,
    )
}

fn finalize_rebased_fork(
    live: &LoroDoc,
    fork: LoroDoc,
    new_peer: PeerID,
    kept: &PeerCounterList,
    unsent_start: &PeerCounterList,
    known_committed: &PeerCounterList,
    rebase_claim: Option<RebasePeerClaim<'_>>,
) -> Result<PeerRefusalRecovery, SyncError> {
    if let Some(claim) = rebase_claim {
        let _ = ensure_peer_claim_in_doc_with_hedge(
            &fork,
            new_peer,
            claim.document_id,
            claim.peer_salt,
            claim.signer,
            claim.signed_at,
            &claim.hedge,
        )?;
    }
    fork.commit();

    let mut fork_val = fork.get_deep_value();
    let mut live_val = live.get_deep_value();
    strip_peer_claims_from_deep_value(&mut fork_val);
    strip_peer_claims_from_deep_value(&mut live_val);
    if fork_val != live_val {
        return Err(SyncError::protocol(
            "peer rebase produced a document whose content differs from live",
        ));
    }

    let mut unsent_base: PeerCounterList = Vec::new();
    for &(peer, kept_ctr) in kept {
        let base = kept_ctr.min(vv_get(unsent_start, peer));
        if base > 0 {
            vv_set(&mut unsent_base, peer, base);
        }
    }
    let base_b64 = encode_map_vv(&unsent_base);
    let update_bytes = export_updates_since(&fork, Some(&base_b64))?;
    if update_bytes.is_empty() {
        return Ok(PeerRefusalRecovery::NothingToCut);
    }
    Ok(PeerRefusalRecovery::Rebase {
        committed_version: encode_map_vv(known_committed),
        fork,
        update_bytes: Zeroizing::new(update_bytes),
    })
}

/// Strips `metadata["peerClaim:*"]` entries (removing `metadata` when empty,
/// e.g. on `container_metadata` docs with only a `container` root) so rebase
/// content equality ignores per-peer claims.
#[inline(never)]
fn strip_peer_claims_from_deep_value(value: &mut LoroValue) {
    let LoroValue::Map(root_map) = value else {
        return;
    };
    let root = root_map.make_mut();
    let remove_empty_meta = match root.get_mut(DOCUMENT_METADATA_MAP_KEY) {
        Some(LoroValue::Map(meta_map)) => {
            let meta = meta_map.make_mut();
            meta.retain(|k, _| !is_peer_claim_metadata_key(k));
            meta.is_empty()
        }
        _ => false,
    };
    if remove_empty_meta {
        let _ = root.remove(DOCUMENT_METADATA_MAP_KEY);
    }
}

type PeerCounterList = Vec<(PeerID, i32)>;

fn vv_find(list: &[(PeerID, i32)], peer: PeerID) -> Option<i32> {
    list.iter().find(|&&(p, _)| p == peer).map(|&(_, c)| c)
}

fn vv_get(list: &[(PeerID, i32)], peer: PeerID) -> i32 {
    vv_find(list, peer).unwrap_or(0)
}

fn vv_set(list: &mut PeerCounterList, peer: PeerID, val: i32) {
    if let Some(slot) = list.iter_mut().find(|(p, _)| *p == peer) {
        slot.1 = val;
    } else {
        list.push((peer, val));
    }
}

fn plan_relay_recovery(
    live: &LoroDoc,
    refusal_kind: PeerRefusalKind,
    mut relay_start: PeerCounterList,
    regressed: &[(PeerID, i32)],
    known_committed: &[(PeerID, i32)],
) -> Result<PeerRefusalRecovery, SyncError> {
    if refusal_kind == PeerRefusalKind::PeerOwned {
        return Ok(PeerRefusalRecovery::NothingToCut);
    }
    let mut lowered = false;
    for &(peer, frontier) in regressed {
        let cur = vv_get(&relay_start, peer);
        if frontier < cur {
            vv_set(&mut relay_start, peer, frontier);
            lowered = true;
        }
    }
    if !lowered {
        return Ok(PeerRefusalRecovery::NothingToRelay);
    }
    let start_b64 = encode_map_vv(&relay_start);
    let update_bytes = export_updates_since(live, Some(&start_b64))?;
    if update_bytes.is_empty() {
        return Ok(PeerRefusalRecovery::NothingToRelay);
    }
    Ok(PeerRefusalRecovery::Relay {
        committed_version: encode_map_vv(known_committed),
        update_bytes: Zeroizing::new(update_bytes),
    })
}

fn close_causal_cut(
    doc: &LoroDoc,
    live_vv: &[(PeerID, i32)],
    kept: &mut PeerCounterList,
) -> Result<(), SyncError> {
    let mut smallest_lamport: Option<u32> = None;
    for &(peer, end) in live_vv {
        let kept_ctr = vv_get(kept, peer);
        if kept_ctr >= end {
            continue;
        }
        let change = doc
            .get_change(ID::new(peer, kept_ctr))
            .ok_or_else(|| SyncError::protocol("missing Loro change for cut op"))?;
        let offset = u32::try_from(kept_ctr.saturating_sub(change.id.counter)).unwrap_or(0);
        let lamport = change.lamport.saturating_add(offset);
        smallest_lamport = Some(smallest_lamport.map_or(lamport, |s| s.min(lamport)));
    }
    let Some(min_lamport) = smallest_lamport else {
        return Ok(());
    };

    let mut above = Vec::new();
    for &(peer, kept_ctr) in kept.iter() {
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
        if change.id.counter >= vv_get(kept, change.id.peer) {
            continue;
        }
        let tainted = change
            .deps
            .iter()
            .any(|dep| dep.counter >= vv_get(kept, dep.peer));
        if tainted {
            vv_set(kept, change.id.peer, change.id.counter);
        }
    }
    Ok(())
}

fn compute_unsent_start(
    live_vv: &[(PeerID, i32)],
    pending_bases: &[Option<&str>],
    queued: &[QueuedRangeBounds],
) -> Result<PeerCounterList, SyncError> {
    let mut start = live_vv.to_vec();
    for &encoded in pending_bases {
        let Some(enc) = encoded else {
            continue;
        };
        let base = vv_to_map(&decode_version_vector(Some(enc))?);
        let peers: Vec<PeerID> = start.iter().map(|&(p, _)| p).collect();
        for peer in peers {
            let b = vv_get(&base, peer);
            let cur = vv_find(&start, peer).unwrap_or(b);
            vv_set(&mut start, peer, cur.min(b));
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
            let from = vv_get(&row_start, peer);
            if end > from {
                let cur = vv_find(&start, peer).unwrap_or(from);
                vv_set(&mut start, peer, cur.min(from));
            }
        }
    }
    Ok(start)
}

fn compute_known_committed(
    live_vv: &[(PeerID, i32)],
    committed: &[(PeerID, i32)],
    unsent_start: &[(PeerID, i32)],
) -> PeerCounterList {
    let mut out = Vec::with_capacity(live_vv.len());
    for &(peer, end) in live_vv {
        let c = vv_get(committed, peer).max(vv_get(unsent_start, peer));
        vv_set(&mut out, peer, end.min(c));
    }
    out
}

fn vv_to_map(vv: &VersionVector) -> PeerCounterList {
    let mut out: PeerCounterList = vv.iter().map(|(&p, &c)| (p, c)).collect();
    tearleads_core::canonical::sort_stable_by_key(&mut out, |&(p, _)| p);
    out
}

fn map_to_vv(map: &[(PeerID, i32)]) -> VersionVector {
    let mut vv = VersionVector::new();
    for &(p, c) in map {
        if c > 0 {
            vv.insert(p, c);
        }
    }
    vv
}

fn encode_map_vv(map: &[(PeerID, i32)]) -> String {
    encode_encoded_version_vector(&map_to_vv(map))
}
