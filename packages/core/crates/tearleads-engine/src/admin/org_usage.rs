//! Organization data-usage snapshot sync (`GET /organizations/{id}/data-usage`),
//! local snapshot reads, and pending blob deletions listing
//! (`GET /organizations/{id}/blobs/pending-deletion`).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::org_ops::{
    ORGANIZATION_DATA_USAGE_PROJECTION_VERSION, OrganizationDataUsageSnapshot,
    load_org_data_usage_snapshot, purge_org_data_usage_snapshots, save_org_data_usage_snapshot,
};
use tearleads_client::repos::org_read_model::{
    OrgPresentationProjection, has_org_presentation_denial, record_org_presentation_denials,
};

use super::http::AdminHttpClient;
pub use super::org_device_usage::{
    OrganizationDeviceDataUsage, OrganizationDeviceDocumentDataUsage,
    OrganizationDeviceDocumentUsageCategoryBreakdown, measure_organization_device_data_usage,
};
use super::org_read_model::is_presentation_access_denied;
pub use super::pending_blobs::{
    PendingBlobDeletion, PendingBlobDeletionStatus, PendingBlobDeletionsPage,
    PendingBlobDeletionsQuery, list_organization_pending_blob_deletions,
};
use super::wire::{req_array, req_non_empty_str, req_obj, req_str, req_u64};
use crate::sync::{SyncError, validate_path_segment};

/// Document usage category matching `ORGANIZATION_DOCUMENT_USAGE_CATEGORIES`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum OrganizationDocumentUsageCategory {
    /// Encrypted container metadata documents (`"containerMetadata"`).
    ContainerMetadata,
    /// Encrypted roster profile documents (`"rosterProfiles"`).
    RosterProfiles,
    /// Encrypted organization profile metadata (`"organizationMetadata"`).
    OrganizationMetadata,
    /// Ordinary user documents (`"user"`).
    User,
}

/// Canonical ordered list of all four document usage categories.
pub const ALL_DOCUMENT_USAGE_CATEGORIES: [OrganizationDocumentUsageCategory; 4] = [
    OrganizationDocumentUsageCategory::ContainerMetadata,
    OrganizationDocumentUsageCategory::RosterProfiles,
    OrganizationDocumentUsageCategory::OrganizationMetadata,
    OrganizationDocumentUsageCategory::User,
];

impl OrganizationDocumentUsageCategory {
    /// Wire and SQLite string representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ContainerMetadata => "containerMetadata",
            Self::RosterProfiles => "rosterProfiles",
            Self::OrganizationMetadata => "organizationMetadata",
            Self::User => "user",
        }
    }

    /// Parses wire/SQLite string representation.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "containerMetadata" => Some(Self::ContainerMetadata),
            "rosterProfiles" => Some(Self::RosterProfiles),
            "organizationMetadata" => Some(Self::OrganizationMetadata),
            "user" => Some(Self::User),
            _ => None,
        }
    }
}

/// Synced server per-category document usage entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationDocumentUsageCategoryBreakdown {
    /// Usage category.
    pub category: OrganizationDocumentUsageCategory,
    /// Stored bytes in this category.
    pub byte_length: u64,
    /// Distinct documents in this category.
    pub document_count: u64,
    /// Total Loro updates across documents in this category.
    pub update_count: u64,
}

/// Synced server document usage totals and per-category breakdown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationDocumentDataUsage {
    /// All four unique categories.
    pub breakdown: Vec<OrganizationDocumentUsageCategoryBreakdown>,
    /// Total document bytes (sum of breakdown).
    pub byte_length: u64,
    /// Total document count (sum of breakdown).
    pub document_count: u64,
    /// Total document update count (sum of breakdown).
    pub update_count: u64,
}

/// Synced server blob usage totals.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationBlobDataUsage {
    /// Total stored blob objects.
    pub blob_count: u64,
    /// Total stored blob bytes.
    pub byte_length: u64,
}

/// Authoritative server data-usage snapshot (`GET /organizations/{id}/data-usage`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationDataUsage {
    /// Owning organization identifier.
    pub organization_id: String,
    /// Blob storage usage.
    pub blobs: OrganizationBlobDataUsage,
    /// Document storage usage.
    pub documents: OrganizationDocumentDataUsage,
    /// Combined document + blob byte length.
    pub total_byte_length: u64,
}

/// Outcome of [`sync_organization_data_usage`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrgDataUsageSyncOutcome {
    /// Snapshot verified and persisted locally.
    Synced(OrganizationDataUsage),
    /// Server denied presentation access (`403`/`404` with
    /// `organization_presentation_access_denied`); denial recorded and local
    /// snapshot purged.
    AccessDenied,
}

/// Parses and validates an `OrganizationDataUsageResponse` wire payload,
/// verifying all four unique categories and exact total sums.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if any field, category set, or sum invariant fails.
pub fn parse_organization_data_usage(value: &Value) -> Result<OrganizationDataUsage, SyncError> {
    let ctx = "org_data_usage";
    let root = req_obj(value, ctx)?;
    let organization_id = req_non_empty_str(root, "organizationId", ctx)?;
    let blobs_obj = req_obj(
        root.get("blobs")
            .ok_or_else(|| SyncError::protocol("org_data_usage missing blobs"))?,
        "org_data_usage.blobs",
    )?;
    let blobs = OrganizationBlobDataUsage {
        blob_count: req_u64(blobs_obj, "blobCount", "org_data_usage.blobs")?,
        byte_length: req_u64(blobs_obj, "byteLength", "org_data_usage.blobs")?,
    };
    let docs_obj = req_obj(
        root.get("documents")
            .ok_or_else(|| SyncError::protocol("org_data_usage missing documents"))?,
        "org_data_usage.documents",
    )?;
    let breakdown_arr = req_array(docs_obj, "breakdown", "org_data_usage.documents")?;
    if breakdown_arr.len() != ALL_DOCUMENT_USAGE_CATEGORIES.len() {
        return Err(SyncError::Protocol(format!(
            "org_data_usage breakdown must have {} entries",
            ALL_DOCUMENT_USAGE_CATEGORIES.len()
        )));
    }
    let mut seen = [false; 4];
    let mut breakdown = Vec::with_capacity(breakdown_arr.len());
    let mut sum_bytes = 0_u128;
    let mut sum_docs = 0_u128;
    let mut sum_updates = 0_u128;
    for item in breakdown_arr {
        let entry = req_obj(item, "org_data_usage.breakdown")?;
        let raw_cat = req_str(entry, "category", "org_data_usage.breakdown")?;
        let category = OrganizationDocumentUsageCategory::parse(&raw_cat).ok_or_else(|| {
            SyncError::Protocol(format!("unknown document usage category '{raw_cat}'"))
        })?;
        let Some(slot) = seen.get_mut(category as usize) else {
            return Err(SyncError::Protocol(format!(
                "unknown document usage category '{raw_cat}'"
            )));
        };
        if *slot {
            return Err(SyncError::Protocol(format!(
                "duplicate document usage category '{raw_cat}'"
            )));
        }
        *slot = true;
        let byte_length = req_u64(entry, "byteLength", "org_data_usage.breakdown")?;
        let document_count = req_u64(entry, "documentCount", "org_data_usage.breakdown")?;
        let update_count = req_u64(entry, "updateCount", "org_data_usage.breakdown")?;
        sum_bytes += u128::from(byte_length);
        sum_docs += u128::from(document_count);
        sum_updates += u128::from(update_count);
        breakdown.push(OrganizationDocumentUsageCategoryBreakdown {
            category,
            byte_length,
            document_count,
            update_count,
        });
    }
    let doc_bytes = req_u64(docs_obj, "byteLength", "org_data_usage.documents")?;
    let doc_count = req_u64(docs_obj, "documentCount", "org_data_usage.documents")?;
    let update_count = req_u64(docs_obj, "updateCount", "org_data_usage.documents")?;
    if u128::from(doc_bytes) != sum_bytes
        || u128::from(doc_count) != sum_docs
        || u128::from(update_count) != sum_updates
    {
        return Err(SyncError::protocol(
            "organization document usage totals do not match breakdown sums",
        ));
    }
    let total_byte_length = req_u64(root, "totalByteLength", ctx)?;
    if u128::from(total_byte_length) != u128::from(doc_bytes) + u128::from(blobs.byte_length) {
        return Err(SyncError::protocol(
            "organization totalByteLength does not equal documents + blobs byteLength",
        ));
    }
    Ok(OrganizationDataUsage {
        organization_id,
        blobs,
        documents: OrganizationDocumentDataUsage {
            breakdown,
            byte_length: doc_bytes,
            document_count: doc_count,
            update_count,
        },
        total_byte_length,
    })
}

/// Fetches `GET /organizations/{organization_id}/data-usage`, validates all
/// totals, and persists the snapshot into `organization_data_usage_snapshots`.
///
/// On `403`/`404` `organization_presentation_access_denied`, records a durable
/// `'usage'` denial BEFORE purging the local snapshot.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP failure, scope mismatch, or
/// storage error.
pub fn sync_organization_data_usage<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    requester_user_id: &str,
    now_iso: &str,
) -> Result<OrgDataUsageSyncOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(organization_id, "organizationId")?;
    let path = format!("/organizations/{organization_id}/data-usage");
    let resp = match client.get_json(&path, true) {
        Ok(v) => v,
        Err(err) if is_presentation_access_denied(&err) => {
            record_org_presentation_denials(
                storage,
                organization_id,
                requester_user_id,
                &[OrgPresentationProjection::Usage],
                now_iso,
            )?;
            let _ =
                purge_org_data_usage_snapshots(storage, organization_id, Some(requester_user_id))?;
            return Ok(OrgDataUsageSyncOutcome::AccessDenied);
        }
        Err(err) => return Err(err),
    };

    let usage = parse_organization_data_usage(&resp)?;
    if usage.organization_id != organization_id {
        return Err(SyncError::Protocol(format!(
            "organization data-usage response scope mismatch: expected {organization_id}, got {}",
            usage.organization_id
        )));
    }
    let breakdown_json = serde_json::to_string(
        &usage
            .documents
            .breakdown
            .iter()
            .map(|b| {
                crate::json_obj! {
                                    "category": b.category.as_str(),
                                    "byteLength": b.byte_length,
                                    "documentCount": b.document_count,
                                    "updateCount": b.update_count,
                }
            })
            .collect::<Vec<_>>(),
    )
    .map_err(|e| SyncError::Protocol(format!("failed to encode usage breakdown JSON: {e}")))?;

    let to_i64 = |v: u64, label: &str| {
        i64::try_from(v).map_err(|_| SyncError::Protocol(format!("data-usage {label} exceeds i64")))
    };
    let snapshot = OrganizationDataUsageSnapshot {
        organization_id: organization_id.to_owned(),
        requester_user_id: requester_user_id.to_owned(),
        projection_version: ORGANIZATION_DATA_USAGE_PROJECTION_VERSION,
        blob_count: to_i64(usage.blobs.blob_count, "blobCount")?,
        blob_byte_length: to_i64(usage.blobs.byte_length, "blobByteLength")?,
        document_byte_length: to_i64(usage.documents.byte_length, "documentByteLength")?,
        document_count: to_i64(usage.documents.document_count, "documentCount")?,
        document_update_count: to_i64(usage.documents.update_count, "documentUpdateCount")?,
        total_byte_length: to_i64(usage.total_byte_length, "totalByteLength")?,
        category_breakdown_json: breakdown_json,
        refreshed_at: now_iso.to_owned(),
    };
    save_org_data_usage_snapshot(storage, &snapshot)?;
    Ok(OrgDataUsageSyncOutcome::Synced(usage))
}

/// Loads the locally cached data-usage snapshot for `(organization_id, requester_user_id)`,
/// returning `Ok(None)` when denied or absent.
///
/// # Errors
/// Returns [`SyncError`] on storage or corrupt stored breakdown JSON.
pub fn load_local_organization_data_usage<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
) -> Result<Option<OrganizationDataUsage>, SyncError> {
    if has_org_presentation_denial(
        storage,
        organization_id,
        requester_user_id,
        OrgPresentationProjection::Usage,
    )? {
        return Ok(None);
    }
    let Some(row) = load_org_data_usage_snapshot(storage, organization_id, requester_user_id)?
    else {
        return Ok(None);
    };
    let breakdown_val: Value = serde_json::from_str(&row.category_breakdown_json).map_err(|e| {
        SyncError::Protocol(format!("corrupt local data-usage breakdown JSON: {e}"))
    })?;
    let wire = crate::json_obj! {
            "organizationId": row.organization_id,
            "blobs": crate::json_obj! {
                "blobCount": row.blob_count,
                "byteLength": row.blob_byte_length,
    },
            "documents": crate::json_obj! {
                "breakdown": breakdown_val,
                "byteLength": row.document_byte_length,
                "documentCount": row.document_count,
                "updateCount": row.document_update_count,
    },
            "totalByteLength": row.total_byte_length,
    };
    parse_organization_data_usage(&wire).map(Some)
}
