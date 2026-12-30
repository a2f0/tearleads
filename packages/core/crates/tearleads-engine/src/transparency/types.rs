//! Domain types and structured error taxonomy for engine-level transparency
//! proof enforcement and atomic dual-pin CAS commitment.

use std::collections::{BTreeMap, VecDeque};

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::document_attribution::TransparencyProofCoords;
use tearleads_client::repos::transparency_pins::{ExpectedTransparencyPin, TransparencyLogPin};
use tearleads_core::keying::KeyingRefusal;
use tearleads_core::transparency::{
    ExpectedLogPinAnchor, KnownLogCheckpoint, TransparencyFreshnessStatus, TransparencyLeaf,
    TransparencyLeafKind, TransparencyManifestObjectKind, TransparencyPinAnchor,
    TransparencyProofEnvelope, TransparencyTrustManifest, TransparencyVerificationPolicy,
    UnwitnessedCheckpointQueue, VerifiedLeafInclusion,
};
use thiserror::Error;

use crate::sync::SyncError;
pub(crate) use crate::sync::error::TransparencyIncidentReport;
use crate::sync::error::TransparencySecurityViolationError;

/// Scope whose authoritative `logId` pin should be captured before an online
/// API request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransparencyLogScope {
    /// Global user-identity / default tier log (`manifest.global_log`).
    Global,
    /// Organization-scoped log (uses org shard if bound in `manifest`,
    /// otherwise `manifest.global_log`).
    Organization(String),
}

/// Unified per-log durable pin snapshot binding the SQLite CAS precondition and
/// verifier pin anchor together so they cannot diverge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedLogPin {
    /// CAS precondition passed to `advance_transparency_log_pin_cas`.
    pub cas: ExpectedTransparencyPin,
    /// Verifier pin anchor and unwitnessed queue passed to `tearleads-core`.
    pub anchor: ExpectedLogPinAnchor,
}

/// Snapshot of durable `transparency_log_pins` captured before sending an
/// online request.
///
/// Per-log CAS preconditions and verifier anchors are stored in a single
/// private map populated exclusively by the capture functions so callers cannot
/// construct divergent CAS/anchor pairs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CapturedTransparencyPins {
    logs: BTreeMap<String, CapturedLogPin>,
    known_checkpoints: Vec<KnownLogCheckpoint>,
}

impl CapturedTransparencyPins {
    pub(super) fn insert_pin_row(&mut self, log_id: &str, pin: Option<&TransparencyLogPin>) {
        let cas = ExpectedTransparencyPin::from_pin(pin);
        let (seen, witnessed, unwitnessed_queue, seen_tree_size, witnessed_tree_size) = match pin {
            Some(existing) => (
                Some(TransparencyPinAnchor::from_checkpoint(
                    &existing.latest_seen_checkpoint,
                )),
                existing
                    .latest_witnessed_checkpoint
                    .as_ref()
                    .map(TransparencyPinAnchor::from_checkpoint),
                existing.unwitnessed_checkpoints.clone(),
                existing.latest_seen_checkpoint.unsigned.tree_size,
                existing
                    .latest_witnessed_checkpoint
                    .as_ref()
                    .map_or(0, |wit| wit.unsigned.tree_size),
            ),
            None => (None, None, UnwitnessedCheckpointQueue::default(), 0, 0),
        };
        let _ = self.logs.insert(
            log_id.to_owned(),
            CapturedLogPin {
                cas,
                anchor: ExpectedLogPinAnchor {
                    seen,
                    witnessed,
                    unwitnessed_queue,
                },
            },
        );
        self.known_checkpoints.push(KnownLogCheckpoint {
            log_id: log_id.to_owned(),
            seen_tree_size,
            witnessed_tree_size,
        });
    }

    /// Returns whether `log_id` was captured before the request.
    #[must_use]
    pub fn contains_log(&self, log_id: &str) -> bool {
        self.logs.contains_key(log_id)
    }

    /// Returns the unified CAS/anchor entry captured for `log_id`, if present.
    #[must_use]
    pub fn get(&self, log_id: &str) -> Option<&CapturedLogPin> {
        self.logs.get(log_id)
    }

    /// Returns the wire `knownCheckpoints` list sorted canonically by `logId`.
    #[must_use]
    pub fn known_checkpoints(&self) -> &[KnownLogCheckpoint] {
        &self.known_checkpoints
    }

    /// Builds the verifier anchor map from the single source-of-truth per-log
    /// map.
    #[must_use]
    pub(super) fn expected_anchors_map(&self) -> BTreeMap<String, ExpectedLogPinAnchor> {
        self.logs
            .iter()
            .map(|(log_id, entry)| (log_id.clone(), entry.anchor.clone()))
            .collect()
    }
}

/// Inputs for atomic transparency enforcement and dual-pin CAS commit.
#[derive(Debug, Clone)]
pub struct TransparencyEnforcementContext<'a> {
    /// Embedded / configured trust manifest pinning trusted logs & witnesses.
    pub manifest: &'a TransparencyTrustManifest,
    /// Pin snapshot captured before the server round trip.
    pub captured: &'a CapturedTransparencyPins,
    /// Server-returned unified multi-log `transparencyProof` envelope.
    pub envelope: &'a TransparencyProofEnvelope,
    /// Leaves required to be proven by `envelope` under authoritative routing.
    pub required_leaves: &'a [TransparencyLeaf],
    /// Additional pinned `logId`s that must be present in `envelope` even when
    /// no leaf in `required_leaves` targets them (e.g. pin-only refresh).
    pub required_log_ids: &'a [&'a str],
    /// Inclusion strictness and freshness ceiling policy.
    pub policy: TransparencyVerificationPolicy,
    /// Canonical trust domain URL recorded on security incidents, if any.
    pub trust_domain: Option<&'a str>,
    /// Operation tag recorded on security incidents (e.g. `"sync.policy"`).
    pub operation: &'a str,
    /// Optional owning organization id recorded on security incidents.
    pub organization_id: Option<&'a str>,
    /// Current local Unix time in seconds.
    pub now_unix_seconds: u64,
    /// Canonical UTC ISO-8601 timestamp for `updated_at` and incidents.
    pub now_iso: &'a str,
}

/// Verified transparency state committed atomically alongside caller state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedTransparencyEnforcement {
    /// Newly persisted durable `transparency_log_pins` rows keyed by `logId`.
    pub pins: BTreeMap<String, TransparencyLogPin>,
    /// Evaluated dual-timer freshness per verified `logId`.
    pub freshness: BTreeMap<String, TransparencyFreshnessStatus>,
    /// Sorted list of verified `logId`s currently in the `(15m, 24h]` degraded
    /// freshness warning window.
    pub degraded_log_ids: Vec<String>,
    /// Verified leaf inclusion coordinates in the exact order of `required_leaves`.
    pub verified_leaves: Vec<VerifiedLeafInclusion>,
}

/// Explicit outcome of atomic transparency enforcement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransparencyEnforcementOutcome<T> {
    /// All proofs verified, dual-pin CAS committed atomically with caller
    /// state, and `value` is ready for use/publication.
    Committed {
        /// Committed pin state, freshness diagnostics, and leaf coordinates.
        verified: VerifiedTransparencyEnforcement,
        /// Caller's committed result produced inside the same SQLite savepoint.
        value: T,
    },
    /// A concurrent local request advanced one or more durable pins since
    /// `captured` was taken, with zero detected equivocation or rollback.
    /// No `security_incidents` row was recorded; caller should recapture
    /// durable pins and retry (or reconcile via bridge consistency proof).
    ConcurrentPinAdvance {
        /// Sorted list of `logId`s whose durable pins moved concurrently.
        moved_log_ids: Vec<String>,
    },
}

/// Structured fail-closed error returned by engine transparency enforcement.
#[derive(Debug, Error)]
pub enum TransparencyEnforcementError {
    /// Proven rollback, equal-`treeSize` `(logRoot, mapRoot)` equivocation, or
    /// failed RFC 9162 consistency proof; a durable `security_incidents` row
    /// was recorded outside the rolled-back savepoint.
    #[error("transparency security violation on {log_id}: {refusal}", log_id = .incident.log_id)]
    SecurityViolation {
        /// Underlying keying refusal.
        refusal: KeyingRefusal,
        /// Recorded security incident evidence and status.
        incident: Box<TransparencyIncidentReport>,
    },
    /// Witness lag or unwitnessed suffix age exceeded `MAX_CHECKPOINT_AGE`
    /// (`24h`) on an online read; fails closed without recording a false
    /// rollback/equivocation incident.
    #[error(
        "transparency witness freshness expired on {log_id} (effective lag {effective_lag_seconds}s)"
    )]
    FreshnessExpired {
        /// Log whose witness freshness exceeded 24h.
        log_id: String,
        /// `max(quorum_age_seconds, unwitnessed_age_seconds.unwrap_or(0))`.
        effective_lag_seconds: u64,
        /// Age of the `M`-th freshest distinct witness cosignature.
        quorum_age_seconds: u64,
        /// Age of the oldest queued unwitnessed checkpoint, if any.
        unwitnessed_age_seconds: Option<u64>,
    },
    /// Response included a pinned `logId` whose durable pin was not captured
    /// in [`CapturedTransparencyPins`] before the request; caller must capture
    /// pins for that log before retrying rather than looping on
    /// `ConcurrentPinAdvance`.
    #[error("transparency logId was not captured before request: {log_id}")]
    UncapturedLog {
        /// Pinned `logId` missing from `captured`.
        log_id: String,
    },
    /// Non-security-incident verification refusal (invalid shape, bad
    /// signature, insufficient witness quorum, missing inclusion proof, or
    /// unpinned `logId`).
    #[error("transparency proof refused: {0}")]
    Refused(#[from] KeyingRefusal),
    /// SQLite storage or corrupt-row failure.
    #[error("transparency storage failure: {0}")]
    Repo(#[from] RepoError),
    /// Caller's post-verification commit closure failed; the enclosing
    /// savepoint rolled back both caller mutations and transparency pin writes.
    #[error("transparency caller commit failed: {0}")]
    CommitFailed(SyncError),
}

impl TransparencyEnforcementError {
    /// Converts this error into a [`SyncError`] for sync/auth callers while
    /// preserving the full [`TransparencyIncidentReport`] for
    /// `record_keying_security_incident`:
    /// - `SecurityViolation` maps to `TransparencySecurityViolation` carrying
    ///   `incident` (`log_id`, `evidence_hashes`, and `incident_recording`;
    ///   skipped on `Recorded`/`NotRetained`, retried with full evidence only
    ///   when `Failed`);
    /// - `FreshnessExpired` maps to `TransparencyWitnessFreshnessExpired`
    ///   (transient availability outage, never a security incident);
    /// - `Refused` maps to `TransparencyProofRefused` (non-violation refusal).
    #[must_use]
    pub(crate) fn into_sync_error(self) -> SyncError {
        match self {
            Self::SecurityViolation { refusal, incident } => {
                SyncError::TransparencySecurityViolation(Box::new(
                    TransparencySecurityViolationError {
                        refusal,
                        incident: *incident,
                    },
                ))
            }
            Self::Refused(refusal) => SyncError::TransparencyProofRefused(Box::new(refusal)),
            Self::FreshnessExpired {
                log_id,
                effective_lag_seconds,
                ..
            } => SyncError::TransparencyWitnessFreshnessExpired(format!(
                "{log_id} ({effective_lag_seconds}s > 24h)"
            )),
            Self::UncapturedLog { log_id } => SyncError::protocol(&format!(
                "transparency logId {log_id} was not captured before request"
            )),
            Self::Repo(err) => SyncError::Repo(err),
            Self::CommitFailed(err) => err,
        }
    }
}

pub(super) struct StorageRef<'a, S: StoragePort + ?Sized>(pub(super) &'a mut S);

impl<S: StoragePort + ?Sized> StoragePort for StorageRef<'_, S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.0.exec(query)
    }
    fn exec_many(
        &mut self,
        sql: &str,
        batch: &[Vec<tearleads_client::ports::SqlValue>],
    ) -> Result<u64, PortError> {
        self.0.exec_many(sql, batch)
    }
    fn exec_batch(&mut self, queries: &[SqlQuery]) -> Result<Vec<SqlQueryResult>, PortError> {
        self.0.exec_batch(queries)
    }
}

pub(crate) fn with_storage_dyn<S: StoragePort + ?Sized, R>(
    storage: &mut S,
    f: impl FnOnce(&mut dyn StoragePort) -> R,
) -> R {
    f(&mut StorageRef(storage))
}

/// Compact-endpoint proof obligation that MUST match a preimage-verified
/// `canonicalLeafJson` inclusion leaf (checked for RFC 6962 `leafHash` binding,
/// `leafKind`, object identity, organization scope, commitment hash, and
/// authoritative log).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactLeafObligation {
    /// Expected `v1` leaf kind.
    pub leaf_kind: TransparencyLeafKind,
    /// Expected manifest/purge object kind (`Container` or `Document`), if applicable.
    pub object_kind: Option<TransparencyManifestObjectKind>,
    /// Expected object/principal/user identifier, if known from request/response/path.
    pub object_id: Option<String>,
    /// Expected owning organization identifier, if known.
    pub organization_id: Option<String>,
    /// Expected 64-hex commitment digest (`stateHash` / `manifestHash`).
    pub lineage_hash: String,
}

impl CompactLeafObligation {
    /// Returns `true` when `leaf` satisfies every bound constraint of this obligation.
    #[must_use]
    pub fn matches_leaf(&self, leaf: &TransparencyLeaf) -> bool {
        if leaf.kind() != self.leaf_kind || leaf.commitment_hash() != self.lineage_hash {
            return false;
        }
        if let Some(org_id) = &self.organization_id
            && leaf.organization_id() != Some(org_id.as_str())
        {
            return false;
        }
        match leaf {
            TransparencyLeaf::RootIdentityPop(l) => {
                self.object_id.as_deref().is_none_or(|id| id == l.user_id)
            }
            TransparencyLeaf::UserDeviceStateHead(l) => {
                self.object_id.as_deref().is_none_or(|id| id == l.user_id)
            }
            TransparencyLeaf::PrincipalPolicyHead(l) => self
                .object_id
                .as_deref()
                .is_none_or(|id| id == l.principal_id),
            TransparencyLeaf::AccessManifestHead(l) => {
                self.object_kind.is_none_or(|k| k == l.object_kind)
                    && self.object_id.as_deref().is_none_or(|id| id == l.object_id)
            }
            TransparencyLeaf::DocumentContentKeyBundle(l) => self
                .object_id
                .as_deref()
                .is_none_or(|id| id == l.document_id),
            TransparencyLeaf::AttachmentBindingEvent(l) => self
                .object_id
                .as_deref()
                .is_none_or(|id| id == l.document_id),
            TransparencyLeaf::PurgeProof(l) => {
                self.object_kind.is_none_or(|k| k == l.object_kind)
                    && self.object_id.as_deref().is_none_or(|id| id == l.object_id)
            }
            TransparencyLeaf::DocumentContentHead(l) => self
                .object_id
                .as_deref()
                .is_none_or(|id| id == l.document_id),
        }
    }
}

const MAX_COORD_CACHE_ENTRIES: usize = 512;
const MAX_UPDATE_COORD_CACHE_ENTRIES: usize = 4_096;

/// Bounded in-memory cache mapping verified `update_id` (`document_content_head`)
/// and `(document_id, content_key_epoch)` pairs to committed transparency log
/// inclusion coordinates for `document_verified_attribution`.
#[derive(Debug, Default, Clone)]
pub struct VerifiedTransparencyCoordsCache {
    by_doc_epoch: BTreeMap<(String, u32), TransparencyProofCoords>,
    insertion_order: VecDeque<(String, u32)>,
    by_update_id: BTreeMap<String, TransparencyProofCoords>,
    update_order: VecDeque<String>,
}

fn resolve_verified_leaf_coords(
    leaf_hash: &str,
    verified: &VerifiedTransparencyEnforcement,
    overflow_coords: &BTreeMap<String, TransparencyProofCoords>,
) -> Option<TransparencyProofCoords> {
    verified
        .verified_leaves
        .iter()
        .find(|v| v.leaf_hash == leaf_hash)
        .map(|v| TransparencyProofCoords {
            log_id: Some(v.log_id.clone()),
            tree_size: i64::try_from(v.tree_size).ok(),
            leaf_index: i64::try_from(v.leaf_index).ok(),
        })
        .or_else(|| overflow_coords.get(leaf_hash).cloned())
}

impl VerifiedTransparencyCoordsCache {
    fn insert_coord(&mut self, key: (String, u32), coords: TransparencyProofCoords) {
        if !self.by_doc_epoch.contains_key(&key) {
            while self.by_doc_epoch.len() >= MAX_COORD_CACHE_ENTRIES {
                let Some(oldest) = self.insertion_order.pop_front() else {
                    break;
                };
                let _ = self.by_doc_epoch.remove(&oldest);
            }
            self.insertion_order.push_back(key.clone());
        }
        let _ = self.by_doc_epoch.insert(key, coords);
    }

    fn insert_update_coord(&mut self, update_id: String, coords: TransparencyProofCoords) {
        if !self.by_update_id.contains_key(&update_id) {
            while self.by_update_id.len() >= MAX_UPDATE_COORD_CACHE_ENTRIES {
                let Some(oldest) = self.update_order.pop_front() else {
                    break;
                };
                let _ = self.by_update_id.remove(&oldest);
            }
            self.update_order.push_back(update_id.clone());
        }
        let _ = self.by_update_id.insert(update_id, coords);
    }

    /// Records verified DEK and `document_content_head` inclusion coordinates.
    pub fn record_from_verified(
        &mut self,
        obligation: &super::extract::ExtractedObligation,
        verified: &VerifiedTransparencyEnforcement,
        overflow_coords: &BTreeMap<String, TransparencyProofCoords>,
    ) {
        for (doc_id, epoch, leaf_hash) in &obligation.attribution_dek_leaves {
            if let Some(coords) = resolve_verified_leaf_coords(leaf_hash, verified, overflow_coords)
            {
                self.insert_coord((doc_id.clone(), *epoch), coords);
            }
        }
        for (update_id, leaf_hash) in &obligation.attribution_content_head_leaves {
            if let Some(coords) = resolve_verified_leaf_coords(leaf_hash, verified, overflow_coords)
            {
                self.insert_update_coord(update_id.clone(), coords);
            }
        }
    }

    /// Looks up verified transparency coordinates for `(document_id, content_key_epoch)`.
    #[must_use]
    pub fn get_for_doc_epoch(
        &self,
        document_id: &str,
        content_key_epoch: u32,
    ) -> TransparencyProofCoords {
        self.by_doc_epoch
            .get(&(document_id.to_owned(), content_key_epoch))
            .cloned()
            .unwrap_or_default()
    }

    /// Looks up verified `document_content_head` coordinates for `update_id`,
    /// falling back to `(document_id, content_key_epoch)` DEK coordinates.
    #[must_use]
    pub fn get_for_update_or_doc_epoch(
        &self,
        update_id: &str,
        document_id: &str,
        content_key_epoch: u32,
    ) -> TransparencyProofCoords {
        if let Some(coords) = self.by_update_id.get(update_id) {
            return coords.clone();
        }
        self.get_for_doc_epoch(document_id, content_key_epoch)
    }

    /// Merges newly verified coordinates from `other` into `self`.
    pub fn merge_from(&mut self, other: &Self) {
        for key in &other.insertion_order {
            if let Some(coords) = other.by_doc_epoch.get(key) {
                self.insert_coord(key.clone(), coords.clone());
            }
        }
        for update_id in &other.update_order {
            if let Some(coords) = other.by_update_id.get(update_id) {
                self.insert_update_coord(update_id.clone(), coords.clone());
            }
        }
    }
}
