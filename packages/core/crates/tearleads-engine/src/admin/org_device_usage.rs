//! On-device SQLite organization data-usage measurement
//! (`measure_organization_device_data_usage`), mirroring `deviceDataUsage.ts`.

use std::collections::BTreeMap;

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};

use super::org_usage::{
    ALL_DOCUMENT_USAGE_CATEGORIES, OrganizationBlobDataUsage, OrganizationDocumentUsageCategory,
};
use crate::sync::SyncError;

/// Per-category local on-device SQLite document usage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationDeviceDocumentUsageCategoryBreakdown {
    /// Usage category.
    pub category: OrganizationDocumentUsageCategory,
    /// Stored local bytes in this category.
    pub byte_length: u64,
    /// Distinct local documents in this category.
    pub document_count: u64,
}

/// Local on-device SQLite document usage summary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationDeviceDocumentDataUsage {
    /// Every category in [`ALL_DOCUMENT_USAGE_CATEGORIES`] order.
    pub breakdown: Vec<OrganizationDeviceDocumentUsageCategoryBreakdown>,
    /// Total local document bytes.
    pub byte_length: u64,
    /// Total local document count.
    pub document_count: u64,
}

/// What this device stores locally in SQLite for one organization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationDeviceDataUsage {
    /// Organization identifier.
    pub organization_id: String,
    /// Local document storage breakdown.
    pub documents: OrganizationDeviceDocumentDataUsage,
    /// Local deduplicated attachment blob storage.
    pub blobs: OrganizationBlobDataUsage,
    /// Combined local document + blob bytes.
    pub total_byte_length: u64,
}

const DEVICE_DATA_USAGE_SQL: &str = r"
  WITH params AS (SELECT ?1 AS organization_id),
  organization_documents AS (
    SELECT
      stored.app_kind AS app_kind,
      stored.local_id AS local_id,
      COALESCE(
        NULLIF(stored.document_id, ''),
        NULLIF(projection.document_id, '')
      ) AS document_id,
      COALESCE(octet_length(stored.document_manifest_bundle), 0)
        + COALESCE(octet_length(stored.content_key_bundle), 0)
        + COALESCE(octet_length(stored.document_kek_targets), 0)
        AS record_byte_length
    FROM documents stored
    CROSS JOIN params
    LEFT JOIN document_projection projection
      ON stored.app_kind = 'documents'
      AND projection.local_id = stored.local_id
    LEFT JOIN containers placement
      ON placement.id = projection.container_id
    LEFT JOIN containers metadata_container
      ON stored.app_kind = 'container-metadata'
      AND metadata_container.id = stored.local_id
    LEFT JOIN dormant_container_metadata dormant
      ON stored.app_kind = 'container-metadata'
      AND dormant.container_id = stored.local_id
    WHERE CASE
      WHEN stored.app_kind = 'container-metadata' THEN COALESCE(
        NULLIF(metadata_container.organization_id, ''),
        NULLIF(dormant.organization_id, '')
      )
      WHEN stored.app_kind = 'documents' THEN COALESCE(
        NULLIF(placement.organization_id, ''),
        NULLIF(projection.organization_id, '')
      )
    END = params.organization_id
  ),
  organization_document_usage AS (
    SELECT
      CASE
        WHEN scoped.app_kind = 'container-metadata'
          THEN 'containerMetadata'
        WHEN EXISTS (
          SELECT 1 FROM organization_read_model_directory_users roster
          WHERE roster.organization_id = params.organization_id
            AND roster.profile_document_id = scoped.document_id
        ) THEN 'rosterProfiles'
        WHEN EXISTS (
          SELECT 1 FROM organization_read_model_state organization
          WHERE organization.organization_id = params.organization_id
            AND organization.profile_document_id = scoped.document_id
        ) THEN 'organizationMetadata'
        ELSE 'user'
      END AS category,
      scoped.record_byte_length
        + COALESCE((
          SELECT SUM(octet_length(checkpoint.snapshot))
          FROM document_history_checkpoints checkpoint
          WHERE checkpoint.app_kind = scoped.app_kind
            AND checkpoint.local_id = scoped.local_id
        ), 0)
        + COALESCE((
          SELECT SUM(octet_length(tail.update_data))
          FROM document_history_updates tail
          WHERE tail.app_kind = scoped.app_kind
            AND tail.local_id = scoped.local_id
        ), 0)
        + COALESCE((
          SELECT octet_length(projected.text)
          FROM document_projection_text projected
          WHERE scoped.app_kind = 'documents'
            AND projected.local_id = scoped.local_id
        ), 0) AS byte_length
    FROM organization_documents scoped
    CROSS JOIN params
  ),
  stored_files AS (
    SELECT local_id, storage_key, byte_length
    FROM document_pending_attachments
    UNION ALL
    SELECT local_id, storage_key, byte_length
    FROM document_attachment_blob_projection
    WHERE detached_at IS NULL
  ),
  organization_files AS (
    SELECT stored_files.storage_key, MAX(stored_files.byte_length) AS byte_length
    FROM stored_files
    CROSS JOIN params
    INNER JOIN document_projection projection
      ON projection.local_id = stored_files.local_id
    LEFT JOIN containers placement
      ON placement.id = projection.container_id
    WHERE COALESCE(
      NULLIF(placement.organization_id, ''),
      NULLIF(projection.organization_id, '')
    ) = params.organization_id
    GROUP BY stored_files.storage_key
  )
  SELECT
    'documents' AS kind,
    category,
    COUNT(*) AS item_count,
    COALESCE(SUM(byte_length), 0) AS byte_length
  FROM organization_document_usage
  GROUP BY category
  UNION ALL
  SELECT
    'blobs' AS kind,
    NULL AS category,
    COUNT(*) AS item_count,
    COALESCE(SUM(byte_length), 0) AS byte_length
  FROM organization_files
";

/// Measures local SQLite document and deduplicated blob storage attributed to
/// `organization_id`, mirroring `measureOrganizationDeviceDataUsage` in
/// `@tearleads/client-sdk`.
///
/// # Errors
/// Returns [`SyncError`] if SQL execution fails or returns malformed counts/categories.
pub fn measure_organization_device_data_usage<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<OrganizationDeviceDataUsage, SyncError> {
    let result = storage.exec(&SqlQuery {
        sql: DEVICE_DATA_USAGE_SQL.to_owned(),
        bindings: vec![SqlValue::Text(organization_id.to_owned())],
    })?;
    let mut by_cat: BTreeMap<OrganizationDocumentUsageCategory, (u64, u64)> = BTreeMap::new();
    let mut blobs = OrganizationBlobDataUsage {
        blob_count: 0,
        byte_length: 0,
    };
    for row in &result.rows {
        let kind = match row.columns.get("kind") {
            Some(SqlValue::Text(s)) => s.as_str(),
            _ => {
                return Err(SyncError::Protocol(
                    "device data usage returned invalid kind column".to_owned(),
                ));
            }
        };
        let item_count = sql_non_neg_u64(row.columns.get("item_count"), "item_count")?;
        let byte_length = sql_non_neg_u64(row.columns.get("byte_length"), "byte_length")?;
        if kind == "blobs" {
            blobs = OrganizationBlobDataUsage {
                blob_count: item_count,
                byte_length,
            };
        } else if kind == "documents" {
            let raw_cat = match row.columns.get("category") {
                Some(SqlValue::Text(s)) => s.as_str(),
                _ => {
                    return Err(SyncError::Protocol(
                        "device data usage returned invalid category column".to_owned(),
                    ));
                }
            };
            let category = OrganizationDocumentUsageCategory::parse(raw_cat).ok_or_else(|| {
                SyncError::Protocol(format!("device data usage unknown category '{raw_cat}'"))
            })?;
            by_cat.insert(category, (byte_length, item_count));
        } else {
            return Err(SyncError::Protocol(format!(
                "device data usage unknown kind '{kind}'"
            )));
        }
    }
    let mut breakdown = Vec::with_capacity(ALL_DOCUMENT_USAGE_CATEGORIES.len());
    let mut doc_bytes = 0_u64;
    let mut doc_count = 0_u64;
    for category in ALL_DOCUMENT_USAGE_CATEGORIES {
        let (byte_length, document_count) = by_cat.get(&category).copied().unwrap_or((0, 0));
        doc_bytes = doc_bytes.saturating_add(byte_length);
        doc_count = doc_count.saturating_add(document_count);
        breakdown.push(OrganizationDeviceDocumentUsageCategoryBreakdown {
            category,
            byte_length,
            document_count,
        });
    }
    let total_byte_length = doc_bytes.saturating_add(blobs.byte_length);
    Ok(OrganizationDeviceDataUsage {
        organization_id: organization_id.to_owned(),
        documents: OrganizationDeviceDocumentDataUsage {
            breakdown,
            byte_length: doc_bytes,
            document_count: doc_count,
        },
        blobs,
        total_byte_length,
    })
}

fn sql_non_neg_u64(val: Option<&SqlValue>, col: &str) -> Result<u64, SyncError> {
    match val {
        Some(SqlValue::Integer(n)) => u64::try_from(*n)
            .map_err(|_| SyncError::Protocol(format!("device data usage returned negative {col}"))),
        _ => Err(SyncError::Protocol(format!(
            "device data usage returned non-integer {col}"
        ))),
    }
}
