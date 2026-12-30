//! Structured verification report and JSON serializer for offline `.tlproof`
//! v1 provenance verification.

use serde_json::Value;
use tearleads_client::repos::document_attribution::VerifiedAttributionSpan;
use tearleads_core::provenance::{VerifiedHistoricalCheckpoint, VerifiedProvenanceLogSummary};

/// Per-update verified provenance entry inside [`VerifiedProvenanceBundleReport`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedProvenanceUpdateReport {
    /// Update UUID.
    pub update_id: String,
    /// Positive server commit sequence.
    pub sequence: u64,
    /// Advisory server-recorded ISO-8601 timestamp.
    pub created_at: String,
    /// Writer-signed ISO-8601 timestamp (`WriteHeader.signedAt`).
    pub signed_at: String,
    /// Verified writer user ID.
    pub writer_user_id: String,
    /// Verified writer device ID.
    pub writer_device_id: String,
    /// Verified writer key fingerprint.
    pub writer_key_fingerprint: String,
    /// Verified `WriteHeader` hash.
    pub write_header_hash: String,
    /// Verified `contentKeyEpoch`.
    pub content_key_epoch: u64,
    /// Verified transparency `logId`.
    pub transparency_log_id: String,
    /// Verified witnessed checkpoint `treeSize`.
    pub transparency_tree_size: u64,
    /// Zero-based Merkle `leafIndex` of `document_content_head`.
    pub transparency_leaf_index: u64,
    /// Authenticated witnessed STH inclusion upper-bound timestamp (Unix seconds).
    pub witnessed_upper_bound_unix_seconds: u64,
    /// Earlier verified update IDs cited by this update's signed `dependencyVersionVector`.
    pub causal_dependency_update_ids: Vec<String>,
}

/// Aggregated contributor summary over verified attribution spans.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvenanceContributorSummary {
    /// Verified uploading user ID.
    pub writer_user_id: String,
    /// Verified uploading key fingerprint.
    pub writer_key_fingerprint: String,
    /// Distinct verified `PeerClaim` author user IDs credited under this uploader.
    pub author_user_ids: Vec<String>,
    /// Number of verified spans attributed to this uploader.
    pub span_count: usize,
    /// Total operations attributed to this uploader.
    pub op_count: i64,
}

/// Full offline `.tlproof` v1 verification report combining cryptographic,
/// manifest/policy/DEK dependency closure, strict-witnessed transparency, Loro
/// replay, `PeerClaim`, and earliest-span attribution verification.
///
/// Offline verification authenticates every signed artifact, dependency edge,
/// and transparency proof without re-evaluating live container ACL grant
/// membership (which online `verifyHistory` checks against live projection).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedProvenanceBundleReport {
    /// Verified document ID.
    pub document_id: String,
    /// Verified organization ID.
    pub organization_id: String,
    /// API origin / identity trust domain.
    pub api_origin: String,
    /// Bundle export timestamp.
    pub exported_at: String,
    /// Whether the bundle's embedded `trustManifest` was used (`false` when an
    /// external caller-pinned trust manifest was provided).
    pub used_embedded_trust_manifest: bool,
    /// Total distinct transparency leaves verified in `witnessedCheckpoint`.
    pub verified_leaf_count: usize,
    /// Number of distinct Loro peers observed during replay.
    pub replayed_peer_count: usize,
    /// Total Loro operations observed during replay.
    pub replayed_op_count: i64,
    /// Per-log verified witnessed quorum summaries.
    pub logs: Vec<VerifiedProvenanceLogSummary>,
    /// Verified historical witnessed checkpoints.
    pub historical_checkpoints: Vec<VerifiedHistoricalCheckpoint>,
    /// Ordered per-update verified provenance entries.
    pub updates: Vec<VerifiedProvenanceUpdateReport>,
    /// Earliest-accepted verified attribution spans (including `authored`/`relayed`/`direct`).
    pub spans: Vec<VerifiedAttributionSpan>,
    /// Aggregated verified contributors.
    pub contributors: Vec<ProvenanceContributorSummary>,
}

fn update_report_to_json(u: &VerifiedProvenanceUpdateReport) -> Value {
    crate::json_obj! {
        "updateId": &u.update_id,
        "sequence": u.sequence,
        "createdAt": &u.created_at,
        "signedAt": &u.signed_at,
        "writerUserId": &u.writer_user_id,
        "writerDeviceId": &u.writer_device_id,
        "writerKeyFingerprint": &u.writer_key_fingerprint,
        "writeHeaderHash": &u.write_header_hash,
        "contentKeyEpoch": u.content_key_epoch,
        "transparencyLogId": &u.transparency_log_id,
        "transparencyTreeSize": u.transparency_tree_size,
        "transparencyLeafIndex": u.transparency_leaf_index,
        "witnessedUpperBoundUnixSeconds": u.witnessed_upper_bound_unix_seconds,
        "causalDependencyUpdateIds": &u.causal_dependency_update_ids,
    }
}

fn span_report_to_json(s: &VerifiedAttributionSpan) -> Value {
    crate::json_obj! {
        "peerId": &s.peer_id,
        "startCounter": s.start_counter,
        "endCounter": s.end_counter,
        "updateId": &s.update_id,
        "writerUserId": &s.writer_user_id,
        "writerDeviceId": &s.writer_device_id,
        "writerKeyFingerprint": &s.writer_key_fingerprint,
        "authorUserId": &s.author_user_id,
        "authorDeviceId": &s.author_device_id,
        "authorKeyFingerprint": &s.author_key_fingerprint,
        "authorityKind": s.authority_kind.as_str(),
        "signedAt": &s.signed_at,
        "serverCreatedAt": &s.server_created_at,
        "transparencyLogId": s.transparency.log_id.as_deref(),
        "transparencyTreeSize": s.transparency.tree_size,
        "transparencyLeafIndex": s.transparency.leaf_index,
    }
}

/// Serializes [`VerifiedProvenanceBundleReport`] to deterministic wire JSON
/// for Protobuf, SDK, CLI `--json`, and app UI consumers.
#[must_use]
pub fn verify_provenance_report_to_json(report: &VerifiedProvenanceBundleReport) -> Value {
    let logs: Vec<Value> = report
        .logs
        .iter()
        .map(|l| {
            crate::json_obj! {
                "logId": &l.log_id,
                "witnessedTreeSize": l.witnessed_tree_size,
                "witnessedLogRoot": &l.witnessed_log_root,
                "quorumTimestampUnixSeconds": l.quorum_timestamp_unix_seconds,
                "witnessedUpperBoundUnixSeconds": l.witnessed_upper_bound_unix_seconds,
                "requiredWitnesses": l.required_witnesses,
                "verifiedWitnessIds": &l.verified_witness_ids,
                "verifiedLeafCount": l.verified_leaf_count,
            }
        })
        .collect();
    let historical: Vec<Value> = report
        .historical_checkpoints
        .iter()
        .map(|h| {
            crate::json_obj! {
                "logId": &h.log_id,
                "treeSize": h.tree_size,
                "quorumTimestampUnixSeconds": h.quorum_timestamp_unix_seconds,
                "witnessedUpperBoundUnixSeconds": h.witnessed_upper_bound_unix_seconds,
            }
        })
        .collect();
    let updates: Vec<Value> = report.updates.iter().map(update_report_to_json).collect();
    let spans: Vec<Value> = report.spans.iter().map(span_report_to_json).collect();
    let contributors: Vec<Value> = report
        .contributors
        .iter()
        .map(|c| {
            crate::json_obj! {
                "writerUserId": &c.writer_user_id,
                "writerKeyFingerprint": &c.writer_key_fingerprint,
                "authorUserIds": &c.author_user_ids,
                "spanCount": c.span_count,
                "opCount": c.op_count,
            }
        })
        .collect();
    let status = if report.used_embedded_trust_manifest {
        "verified_unpinned"
    } else {
        "verified"
    };
    crate::json_obj! {
        "status": status,
        "documentId": &report.document_id,
        "organizationId": &report.organization_id,
        "apiOrigin": &report.api_origin,
        "exportedAt": &report.exported_at,
        "usedEmbeddedTrustManifest": report.used_embedded_trust_manifest,
        "writerAclEvaluated": false,
        "verifiedLeafCount": report.verified_leaf_count,
        "replayedPeerCount": report.replayed_peer_count,
        "replayedOpCount": report.replayed_op_count,
        "logs": logs,
        "historicalCheckpoints": historical,
        "updates": updates,
        "spans": spans,
        "contributors": contributors,
    }
}
