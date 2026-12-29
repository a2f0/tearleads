//! Per-device document peer ownership and dependency frontier judgement.
//!
//! This is the single source of truth for the server's document peer-ownership
//! rule (`document_peer_owners`). A document write request's updates are walked
//! in request order:
//!
//! 1. Each update's dependencies must lie within the frontier the walk has
//!    reached (committed before the request, or written by an earlier update of
//!    the same request).
//! 2. Each span ending at or below the reached frontier re-asserts already
//!    committed counters, which any writer may do.
//! 3. Each span ending past the reached frontier either claims an unowned peer
//!    for the writer's signing device, extends a peer already owned by that
//!    exact `(user_id, device_id, key_fingerprint)` triple, or refuses the
//!    request as `PeerOwned`.
//!
//! Device signer names (`device:<device_id>:<state_hash>`) are canonicalized to
//! `<device_id>` so advancing the user's device state chain never displaces an
//! existing device's peer ownership, while a sibling device or root key of the
//! same user is strictly refused. Any non-device signer name canonicalizes to
//! [`ROOT_PEER_OWNER_DEVICE_ID`] (`"root"`).

use crate::CoreError;
use crate::canonical::{
    ArtifactSigner, StringMap, StringSet, compare_canonical_strings, parse_artifact_signer,
    sort_stable_by,
};
use crate::keying::limits::MAX_DOCUMENT_PEER_FRONTIERS;

/// Canonical `owner_device_id` stored for peers owned by a user's root signing
/// key (as opposed to an active device in `user_devices`).
pub const ROOT_PEER_OWNER_DEVICE_ID: &str = "root";

/// Sentinel `owner_device_id` and `owner_key_fingerprint` stored for pre-purge
/// peers reclaimed during personal-organization billing-purge recovery so any
/// device of `owner_user_id` can converge partially seen pre-purge peers
/// without duplicating operations. Live post-purge peers rotate `peer_salt`
/// and use exact per-device ownership.
pub const USER_RECOVERY_PEER_OWNER_DEVICE_ID: &str = "user-recovery";

/// Canonical owner identity persisted in `document_peer_owners`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentPeerOwner {
    /// Owning user id.
    pub user_id: String,
    /// Canonical device id: `"root"` for the root signing key, a 36-character
    /// lowercase device UUID for a device key, `"user-recovery"` for an
    /// authorized personal billing-purge recovery claim, or `""` for a
    /// fail-closed migrated row with no known write header.
    pub device_id: String,
    /// Signing key fingerprint of the owning key, `"user-recovery"` for a
    /// billing-purge recovery claim, or `""` for a fail-closed migrated row.
    pub key_fingerprint: String,
}

/// One peer's committed frontier (exclusive) and optional canonical owner prior
/// to the request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommittedDocumentPeer {
    /// Loro peer id.
    pub peer_id: String,
    /// Highest committed exclusive end counter prior to the request.
    pub committed_end_counter: u64,
    /// Canonical owner stored in `document_peer_owners`, if claimed.
    pub owner: Option<DocumentPeerOwner>,
}

/// One peer counter bound named by an update's dependency vector or span.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentPeerCounter {
    /// Loro peer id.
    pub peer_id: String,
    /// Exclusive end counter.
    pub end_counter: u64,
}

/// One update of a document write request: its dependencies, then its spans.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentUpdatePeers {
    /// Causal dependencies declared by the update.
    pub dependencies: Vec<DocumentPeerCounter>,
    /// Peer counter spans written by the update.
    pub spans: Vec<DocumentPeerCounter>,
}

/// One refused peer and its committed frontier prior to the request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentPeerFrontier {
    /// Loro peer id.
    pub peer_id: String,
    /// Highest committed exclusive end counter prior to the request.
    pub committed_end_counter: u64,
}

/// Outcome of judging a document write's peer spans and dependencies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentPeerVerdictOutcome {
    /// Every dependency was committed and every frontier-extending span either
    /// claimed an unowned peer or belonged to the writer's signing device.
    Accepted {
        /// Unowned peers claimed by the request, in canonical UTF-16 order.
        claimed_peer_ids: Vec<String>,
    },
    /// At least one span extended past the frontier of a peer owned by another
    /// user, device, or signing key. Outranks `DependencyUncommitted`.
    PeerOwned {
        /// Up to [`MAX_DOCUMENT_PEER_FRONTIERS`] refused peers in canonical
        /// UTF-16 order, reporting their pre-request committed frontiers.
        peer_frontiers: Vec<DocumentPeerFrontier>,
    },
    /// At least one dependency lay past the frontier reached when the update
    /// was walked.
    DependencyUncommitted {
        /// Up to [`MAX_DOCUMENT_PEER_FRONTIERS`] refused peers in canonical
        /// UTF-16 order, reporting their pre-request committed frontiers.
        peer_frontiers: Vec<DocumentPeerFrontier>,
    },
}

/// Full verdict including the canonicalized writer owner identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentPeerVerdict {
    /// Canonical `(user_id, device_id, key_fingerprint)` for the request's
    /// writer, ready to persist for each peer in `claimed_peer_ids`.
    pub writer_owner: DocumentPeerOwner,
    /// Accepted claim set or structured refusal.
    pub outcome: DocumentPeerVerdictOutcome,
}

/// Canonicalizes a verified artifact signer device name to its stable
/// `owner_device_id`: `<device_id>` for `device:<device_id>:<state_hash>`, or
/// [`ROOT_PEER_OWNER_DEVICE_ID`] (`"root"`) for root keys.
#[must_use]
pub fn canonical_peer_owner_device_id(device_name: &str) -> &str {
    match parse_artifact_signer(device_name) {
        ArtifactSigner::Root => ROOT_PEER_OWNER_DEVICE_ID,
        ArtifactSigner::Device { device_id, .. } => device_id,
    }
}

#[derive(Clone, Copy)]
enum PeerState {
    Unowned {
        committed: u64,
        reached: u64,
    },
    CommittedOwner {
        committed: u64,
        reached: u64,
        owner_index: usize,
    },
    ClaimedByWriter {
        committed: u64,
        reached: u64,
    },
}

impl PeerState {
    const fn committed(self) -> u64 {
        match self {
            Self::Unowned { committed, .. }
            | Self::CommittedOwner { committed, .. }
            | Self::ClaimedByWriter { committed, .. } => committed,
        }
    }

    const fn reached(self) -> u64 {
        match self {
            Self::Unowned { reached, .. }
            | Self::CommittedOwner { reached, .. }
            | Self::ClaimedByWriter { reached, .. } => reached,
        }
    }
}

fn named_frontiers(peer_ids: StringSet, peers: &StringMap<PeerState>) -> Vec<DocumentPeerFrontier> {
    let mut ids = peer_ids.into_vec();
    sort_stable_by(&mut ids, |left, right| {
        compare_canonical_strings(left, right)
    });
    ids.truncate(MAX_DOCUMENT_PEER_FRONTIERS);
    ids.into_iter()
        .map(|peer_id| DocumentPeerFrontier {
            committed_end_counter: peers.get(&peer_id).map_or(0, |state| state.committed()),
            peer_id,
        })
        .collect()
}

fn init_peer_states(
    committed_peers: &[CommittedDocumentPeer],
) -> Result<StringMap<PeerState>, CoreError> {
    let mut peers = StringMap::<PeerState>::new();
    for (owner_index, peer) in committed_peers.iter().enumerate() {
        if peers.contains_key(&peer.peer_id) {
            return Err(CoreError::InvalidArgument(
                "committed_peers must not contain duplicate peer_id entries".to_owned(),
            ));
        }
        let state = if peer.owner.is_some() {
            PeerState::CommittedOwner {
                committed: peer.committed_end_counter,
                reached: peer.committed_end_counter,
                owner_index,
            }
        } else {
            PeerState::Unowned {
                committed: peer.committed_end_counter,
                reached: peer.committed_end_counter,
            }
        };
        let _ = peers.insert(peer.peer_id.clone(), state);
    }
    Ok(peers)
}

fn owner_allows_writer(
    committed_owner: &DocumentPeerOwner,
    writer_device_owner: &DocumentPeerOwner,
) -> bool {
    if committed_owner.device_id == USER_RECOVERY_PEER_OWNER_DEVICE_ID
        && committed_owner.key_fingerprint == USER_RECOVERY_PEER_OWNER_DEVICE_ID
    {
        committed_owner.user_id == writer_device_owner.user_id
    } else {
        committed_owner == writer_device_owner
    }
}

fn walk_update_spans(
    spans: &[DocumentPeerCounter],
    committed_peers: &[CommittedDocumentPeer],
    writer_device_owner: &DocumentPeerOwner,
    peers: &mut StringMap<PeerState>,
    claimed: &mut StringSet,
    foreign_owned: &mut StringSet,
) {
    for span in spans {
        if let Some(state) = peers.get_mut(&span.peer_id) {
            if span.end_counter <= state.reached() {
                continue;
            }
            match *state {
                PeerState::Unowned { committed, .. } => {
                    *state = PeerState::ClaimedByWriter {
                        committed,
                        reached: span.end_counter,
                    };
                    claimed.insert_str(&span.peer_id);
                }
                PeerState::ClaimedByWriter { committed, .. } => {
                    *state = PeerState::ClaimedByWriter {
                        committed,
                        reached: span.end_counter,
                    };
                }
                PeerState::CommittedOwner {
                    committed,
                    owner_index,
                    ..
                } => {
                    *state = PeerState::CommittedOwner {
                        committed,
                        reached: span.end_counter,
                        owner_index,
                    };
                    let allowed = committed_peers
                        .get(owner_index)
                        .and_then(|committed_peer| committed_peer.owner.as_ref())
                        .is_some_and(|committed_owner| {
                            owner_allows_writer(committed_owner, writer_device_owner)
                        });
                    if !allowed {
                        foreign_owned.insert_str(&span.peer_id);
                    }
                }
            }
        } else if span.end_counter > 0 {
            let _ = peers.insert(
                span.peer_id.clone(),
                PeerState::ClaimedByWriter {
                    committed: 0,
                    reached: span.end_counter,
                },
            );
            claimed.insert_str(&span.peer_id);
        }
    }
}

/// Judges a document write request's dependencies and peer spans under
/// per-device ownership.
///
/// Stored `committed_peers[i].owner.device_id` values are compared verbatim
/// without re-canonicalization so fail-closed migrated rows (carrying empty
/// `device_id` or `key_fingerprint`) never match any live writer.
///
/// When `claim_as_user_recovery` is `true`, newly claimed unowned peers return
/// `writer_owner` with [`USER_RECOVERY_PEER_OWNER_DEVICE_ID`] for both
/// `device_id` and `key_fingerprint`; existing device-owned, root-owned, and
/// fail-closed migrated peers still require an exact
/// `(user_id, device_id, key_fingerprint)` match.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `writer_user_id` or
/// `writer_key_fingerprint` is empty, or if `committed_peers` contains
/// duplicate `peer_id` entries.
pub fn judge_document_peer_spans(
    committed_peers: &[CommittedDocumentPeer],
    updates: &[DocumentUpdatePeers],
    writer_user_id: &str,
    writer_device_name: &str,
    writer_key_fingerprint: &str,
    claim_as_user_recovery: bool,
) -> Result<DocumentPeerVerdict, CoreError> {
    if writer_user_id.is_empty() {
        return Err(CoreError::InvalidArgument(
            "writer_user_id must not be empty".to_owned(),
        ));
    }
    if writer_key_fingerprint.is_empty() {
        return Err(CoreError::InvalidArgument(
            "writer_key_fingerprint must not be empty".to_owned(),
        ));
    }

    let writer_device_owner = DocumentPeerOwner {
        user_id: writer_user_id.to_owned(),
        device_id: canonical_peer_owner_device_id(writer_device_name).to_owned(),
        key_fingerprint: writer_key_fingerprint.to_owned(),
    };
    let writer_owner = if claim_as_user_recovery {
        DocumentPeerOwner {
            user_id: writer_user_id.to_owned(),
            device_id: USER_RECOVERY_PEER_OWNER_DEVICE_ID.to_owned(),
            key_fingerprint: USER_RECOVERY_PEER_OWNER_DEVICE_ID.to_owned(),
        }
    } else {
        writer_device_owner.clone()
    };
    let mut peers = init_peer_states(committed_peers)?;
    let mut claimed = StringSet::new();
    let mut foreign_owned = StringSet::new();
    let mut uncommitted = StringSet::new();

    for update in updates {
        for dep in &update.dependencies {
            let reached = peers.get(&dep.peer_id).map_or(0, |state| state.reached());
            if dep.end_counter > reached {
                uncommitted.insert_str(&dep.peer_id);
            }
        }
        walk_update_spans(
            &update.spans,
            committed_peers,
            &writer_device_owner,
            &mut peers,
            &mut claimed,
            &mut foreign_owned,
        );
    }

    let outcome = if !foreign_owned.is_empty() {
        DocumentPeerVerdictOutcome::PeerOwned {
            peer_frontiers: named_frontiers(foreign_owned, &peers),
        }
    } else if !uncommitted.is_empty() {
        DocumentPeerVerdictOutcome::DependencyUncommitted {
            peer_frontiers: named_frontiers(uncommitted, &peers),
        }
    } else {
        let mut claimed_peer_ids = claimed.into_vec();
        sort_stable_by(&mut claimed_peer_ids, |left, right| {
            compare_canonical_strings(left, right)
        });
        DocumentPeerVerdictOutcome::Accepted { claimed_peer_ids }
    };

    Ok(DocumentPeerVerdict {
        writer_owner,
        outcome,
    })
}
