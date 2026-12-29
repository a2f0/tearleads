//! Report encoding and stop-reason types for [`super::step_doc_verify`].

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::StoragePort;

use crate::crdt::{encode_base64, export_full_history_snapshot};
use crate::editing::{
    CreditedHistoryUpdate, compare_local_and_signed_docs, credit_document_history_updates,
};

use super::SyncError;
use super::document_pull_judge::AcceptedRemoteUpdate;
use super::tail_settlement::reconstruct_document_from_storage;

pub(super) fn append_credited_page_updates(
    credited: &mut Vec<CreditedHistoryUpdate>,
    accepted: &[AcceptedRemoteUpdate],
) {
    for acc in accepted {
        credited.push(CreditedHistoryUpdate {
            created_at: acc.created_at.clone(),
            partial_end_version_vector: acc.partial_end_vv.clone(),
            partial_start_version_vector: acc.partial_start_vv.clone(),
            signed_at: acc.verified_header.signed_at.clone(),
            update_id: acc.id.clone(),
            writer_device_id: acc.verified_header.writer_device_id.clone(),
            writer_key_fingerprint: acc.verified_header.writer_key_fingerprint.clone(),
            writer_user_id: acc.verified_header.writer_user_id.clone(),
        });
    }
}

/// Explicit early-stop reason for raw signed-history verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum VerifyStopReason {
    /// Server reported or streamed more than `max_updates`.
    TooLarge,
    /// Server repeated a pagination cursor during streaming.
    Rejected,
    /// Verification could not complete (empty/non-advancing stream or hard page bound).
    Unsettled,
}

impl VerifyStopReason {
    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::TooLarge => "too_large",
            Self::Rejected => "rejected",
            Self::Unsettled => "unsettled",
        }
    }
}

/// Inputs required to encode the final `verifyDocumentHistory` JSON payload.
pub(super) struct VerifyHistoryReportInput<'a> {
    pub(super) app_kind: &'a str,
    pub(super) local_id: &'a str,
    pub(super) signed: &'a LoroDoc,
    pub(super) stop_reason: Option<VerifyStopReason>,
    pub(super) credited: &'a [CreditedHistoryUpdate],
    pub(super) served_update_count: usize,
    pub(super) void_update_count: usize,
}

/// Compares the local reconstructed document against the signed scratch doc
/// and encodes the final `verifyDocumentHistory` JSON result payload.
pub(super) fn build_verify_history_report<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &VerifyHistoryReportInput<'_>,
) -> Result<Value, SyncError> {
    if let Some(reason) = input.stop_reason {
        return Ok(crate::json_obj! {
            "status": "unavailable",
            "reason": reason.as_str(),
            "servedUpdateCount": input.served_update_count,
            "voidUpdateCount": input.void_update_count,
        });
    }
    if input.served_update_count == 0 {
        return Ok(crate::json_obj! {
            "status": "unavailable",
            "reason": "not_synced",
            "servedUpdateCount": 0,
            "voidUpdateCount": input.void_update_count,
        });
    }
    let recon = reconstruct_document_from_storage(storage, input.app_kind, input.local_id, 1)?;
    let comparison = compare_local_and_signed_docs(&recon.doc, input.signed);
    let ranges = credit_document_history_updates(input.credited)?;
    let local_version: Vec<Value> = comparison
        .local_frontiers
        .iter()
        .map(|entry| {
            crate::json_obj! {
                "peerId": entry.peer_id.to_string(),
                "counter": entry.counter,
            }
        })
        .collect();
    let encoded_ranges: Vec<Value> = ranges
        .into_iter()
        .map(|r| {
            crate::json_obj! {
                "authorityKind": r.authority_kind,
                "createdAt": r.created_at,
                "endCounter": r.end_counter,
                "peerId": r.peer_id,
                "signedAt": r.signed_at,
                "startCounter": r.start_counter,
                "updateId": r.update_id,
                "writerDeviceId": r.writer_device_id,
                "writerKeyFingerprint": r.writer_key_fingerprint,
                "writerUserId": r.writer_user_id,
            }
        })
        .collect();
    if comparison.matches {
        return Ok(crate::json_obj! {
            "status": "verified",
            "localVersion": local_version,
            "ranges": encoded_ranges,
            "serverAhead": comparison.server_ahead,
            "servedUpdateCount": input.served_update_count,
            "voidUpdateCount": input.void_update_count,
        });
    }
    let signed_snap = export_full_history_snapshot(input.signed)?;
    Ok(crate::json_obj! {
        "status": "mismatch",
        "localVersion": local_version,
        "ranges": encoded_ranges,
        "serverAhead": comparison.server_ahead,
        "servedUpdateCount": input.served_update_count,
        "voidUpdateCount": input.void_update_count,
        "signedSnapshotBase64": encode_base64(&signed_snap),
    })
}
