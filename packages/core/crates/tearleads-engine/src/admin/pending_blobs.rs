//! Pending blob deletion types, wire parser, and organization listing
//! (`GET /organizations/{id}/blobs/pending-deletion`).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};

use super::http::AdminHttpClient;
use super::wire::{
    opt_str, push_query_param, req_array, req_non_empty_str, req_obj, req_str, req_u64,
};
use crate::sync::{SyncError, validate_path_segment};

/// Lifecycle status of a pending blob deletion entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PendingBlobDeletionStatus {
    /// Dereferenced orphan waiting out its grace period (`"grace-period"`).
    GracePeriod,
    /// Eligible for pruning (`"eligible"`).
    Eligible,
    /// Pruned metadata awaiting physical object deletion (`"deletion-pending"`).
    DeletionPending,
}

impl PendingBlobDeletionStatus {
    /// Parses wire status string.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "grace-period" => Some(Self::GracePeriod),
            "eligible" => Some(Self::Eligible),
            "deletion-pending" => Some(Self::DeletionPending),
            _ => None,
        }
    }
}

/// One pending blob deletion metadata row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingBlobDeletion {
    /// Blob identifier.
    pub blob_id: String,
    /// Owning organization identifier.
    pub organization_id: String,
    /// Stored encrypted object byte length.
    pub byte_length: u64,
    /// Current lifecycle stage.
    pub status: PendingBlobDeletionStatus,
    /// Timestamp when dereferenced, if known.
    pub dereferenced_at: Option<String>,
    /// Earliest timestamp eligible for pruning, if set.
    pub eligible_after: Option<String>,
    /// Last reclaim attempt timestamp, if any.
    pub reclaim_attempted_at: Option<String>,
    /// Pruning timestamp, if already pruned.
    pub pruned_at: Option<String>,
    /// Last object storage delete attempt timestamp, if any.
    pub object_delete_attempted_at: Option<String>,
}

/// Paged pending blob deletions response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingBlobDeletionsPage {
    /// Rows ordered by `blobId`.
    pub blobs: Vec<PendingBlobDeletion>,
    /// Cursor (`nextAfterId`) to request the next page, or `None` when exhausted.
    pub next_after_id: Option<String>,
}

/// Query parameters for pending blob deletion listings.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PendingBlobDeletionsQuery {
    /// Opaque `nextAfterId` cursor (max 512 bytes).
    pub cursor: Option<String>,
    /// Page size (`1..=100`).
    pub limit: Option<u32>,
}

/// Lists pending blob deletions for an organization via
/// `GET /organizations/{organization_id}/blobs/pending-deletion`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, invalid query params, HTTP error,
/// or malformed response.
pub fn list_organization_pending_blob_deletions<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    query: &PendingBlobDeletionsQuery,
) -> Result<PendingBlobDeletionsPage, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    validate_pending_blob_deletions_query(query)?;
    let mut path = format!("/organizations/{organization_id}/blobs/pending-deletion");
    if let Some(cursor) = query.cursor.as_deref() {
        push_query_param(&mut path, "cursor", cursor);
    }
    if let Some(limit) = query.limit {
        push_query_param(&mut path, "limit", &limit.to_string());
    }
    let resp = client.get_json(&path, true)?;
    parse_pending_blob_deletions_page(&resp)
}

pub(crate) fn validate_pending_blob_deletions_query(
    query: &PendingBlobDeletionsQuery,
) -> Result<(), SyncError> {
    if let Some(cursor) = query.cursor.as_deref()
        && (cursor.is_empty() || cursor.len() > 512)
    {
        return Err(SyncError::Protocol(
            "pending blob deletions cursor must be 1..=512 bytes".to_owned(),
        ));
    }
    if let Some(limit) = query.limit
        && !(1..=100).contains(&limit)
    {
        return Err(SyncError::Protocol(format!(
            "pending blob deletions limit {limit} must be in 1..=100"
        )));
    }
    Ok(())
}

pub(crate) fn parse_pending_blob_deletions_page(
    value: &Value,
) -> Result<PendingBlobDeletionsPage, SyncError> {
    let ctx = "pending_blob_deletions";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "blobs", ctx)?;
    let mut blobs = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = req_obj(item, "pending_blob_deletions.item")?;
        let raw_status = req_str(obj, "status", ctx)?;
        let status = PendingBlobDeletionStatus::parse(&raw_status).ok_or_else(|| {
            SyncError::Protocol(format!(
                "invalid pending blob deletion status '{raw_status}'"
            ))
        })?;
        blobs.push(PendingBlobDeletion {
            blob_id: req_non_empty_str(obj, "blobId", ctx)?,
            organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
            byte_length: req_u64(obj, "byteLength", ctx)?,
            status,
            dereferenced_at: opt_str(obj, "dereferencedAt", ctx)?,
            eligible_after: opt_str(obj, "eligibleAfter", ctx)?,
            reclaim_attempted_at: opt_str(obj, "reclaimAttemptedAt", ctx)?,
            pruned_at: opt_str(obj, "prunedAt", ctx)?,
            object_delete_attempted_at: opt_str(obj, "objectDeleteAttemptedAt", ctx)?,
        });
    }
    let next_after_id = opt_str(root, "nextAfterId", ctx)?;
    Ok(PendingBlobDeletionsPage {
        blobs,
        next_after_id,
    })
}
