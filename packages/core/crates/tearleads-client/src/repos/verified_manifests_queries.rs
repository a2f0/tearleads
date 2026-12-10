//! Query helpers for `verified_access_manifest_bundles`.

use std::collections::BTreeSet;

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::verified_manifests::{
    KEK_LEVEL_OBJECT_KIND, VerifiedAccessManifestBundle, VerifiedKekLevelHeader,
};
use super::{RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, req_i64, req_text};

fn parse_bundle_row(row: &SqlRow) -> Result<VerifiedAccessManifestBundle, RepoError> {
    let table = "verified_access_manifest_bundles";
    Ok(VerifiedAccessManifestBundle {
        manifest_hash: req_text(row, table, "manifest_hash")?,
        organization_id: req_text(row, table, "organization_id")?,
        object_kind: req_text(row, table, "object_kind")?,
        object_id: req_text(row, table, "object_id")?,
        epoch: req_i64(row, table, "epoch")?,
        bundle_json: req_text(row, table, "bundle_json")?,
        bundle_digest: req_text(row, table, "bundle_digest")?,
        verified_at: req_text(row, table, "verified_at")?,
    })
}

/// Lists cached manifest bundles for one `(organization_id, object_kind, object_id)`
/// ordered by `epoch DESC, manifest_hash ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_object_manifest_bundles<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    object_kind: &str,
    object_id: &str,
    limit: i64,
) -> Result<Vec<VerifiedAccessManifestBundle>, RepoError> {
    if limit <= 0 {
        return Ok(Vec::new());
    }
    let res = exec_sql(
        storage,
        r#"SELECT manifest_hash, organization_id, object_kind, object_id,
                  epoch, bundle_json, bundle_digest, verified_at
           FROM "verified_access_manifest_bundles"
           WHERE organization_id = ?1 AND object_kind = ?2 AND object_id = ?3
           ORDER BY epoch DESC, manifest_hash ASC
           LIMIT ?4"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(object_kind.to_owned()),
            SqlValue::Text(object_id.to_owned()),
            SqlValue::Integer(limit),
        ],
    )?;
    res.rows.iter().map(parse_bundle_row).collect()
}

/// Lists cached container KEK-level headers for `organization_id`, ordered by
/// `epoch DESC, verified_at DESC, manifest_hash ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_org_kek_level_headers<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Vec<VerifiedKekLevelHeader>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT manifest_hash, object_id, epoch, bundle_digest, verified_at
           FROM "verified_access_manifest_bundles"
           WHERE organization_id = ?1 AND object_kind = ?2
           ORDER BY epoch DESC, verified_at DESC, manifest_hash ASC"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(KEK_LEVEL_OBJECT_KIND.to_owned()),
        ],
    )?;
    let table = "verified_access_manifest_bundles";
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        out.push(VerifiedKekLevelHeader {
            manifest_hash: req_text(row, table, "manifest_hash")?,
            container_id: req_text(row, table, "object_id")?,
            epoch: req_i64(row, table, "epoch")?,
            bundle_digest: req_text(row, table, "bundle_digest")?,
            verified_at: req_text(row, table, "verified_at")?,
        });
    }
    Ok(out)
}

/// Lists recent non-KEK-level manifest bundles for `organization_id`, excluding
/// any hashes in `exclude_hashes`, ordered by `verified_at DESC, manifest_hash ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_recent_org_manifest_bundles<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    exclude_hashes: &BTreeSet<String>,
    limit: i64,
    offset: i64,
) -> Result<Vec<VerifiedAccessManifestBundle>, RepoError> {
    if limit <= 0 || offset < 0 {
        return Ok(Vec::new());
    }
    let res = if exclude_hashes.is_empty() {
        exec_sql(
            storage,
            r#"SELECT manifest_hash, organization_id, object_kind, object_id,
                      epoch, bundle_json, bundle_digest, verified_at
               FROM "verified_access_manifest_bundles"
               WHERE organization_id = ?1 AND object_kind != ?2
               ORDER BY verified_at DESC, manifest_hash ASC
               LIMIT ?3 OFFSET ?4"#,
            vec![
                SqlValue::Text(organization_id.to_owned()),
                SqlValue::Text(KEK_LEVEL_OBJECT_KIND.to_owned()),
                SqlValue::Integer(limit),
                SqlValue::Integer(offset),
            ],
        )?
    } else if exclude_hashes.len() <= SQLITE_IN_BATCH_SIZE {
        let mut bindings = vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(KEK_LEVEL_OBJECT_KIND.to_owned()),
        ];
        let placeholders = in_placeholders(3, exclude_hashes.len());
        for hash in exclude_hashes {
            bindings.push(SqlValue::Text(hash.clone()));
        }
        let limit_idx = 3 + exclude_hashes.len();
        let offset_idx = limit_idx + 1;
        bindings.push(SqlValue::Integer(limit));
        bindings.push(SqlValue::Integer(offset));
        exec_sql(
            storage,
            &format!(
                r#"SELECT manifest_hash, organization_id, object_kind, object_id,
                          epoch, bundle_json, bundle_digest, verified_at
                   FROM "verified_access_manifest_bundles"
                   WHERE organization_id = ?1
                     AND object_kind != ?2
                     AND manifest_hash NOT IN ({placeholders})
                   ORDER BY verified_at DESC, manifest_hash ASC
                   LIMIT ?{limit_idx} OFFSET ?{offset_idx}"#
            ),
            bindings,
        )?
    } else {
        return list_recent_org_manifest_bundles_large_exclude(
            storage,
            organization_id,
            exclude_hashes,
            limit,
            offset,
        );
    };
    res.rows.iter().map(parse_bundle_row).collect()
}

fn list_recent_org_manifest_bundles_large_exclude<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    exclude_hashes: &BTreeSet<String>,
    limit: i64,
    offset: i64,
) -> Result<Vec<VerifiedAccessManifestBundle>, RepoError> {
    let target_len = usize::try_from(limit).unwrap_or(usize::MAX);
    let mut skipped = 0_i64;
    let mut page_offset = 0_i64;
    let page_size = i64::try_from(SQLITE_IN_BATCH_SIZE).unwrap_or(400);
    let mut out = Vec::new();
    while out.len() < target_len {
        let res = exec_sql(
            storage,
            r#"SELECT manifest_hash, organization_id, object_kind, object_id,
                      epoch, bundle_json, bundle_digest, verified_at
               FROM "verified_access_manifest_bundles"
               WHERE organization_id = ?1 AND object_kind != ?2
               ORDER BY verified_at DESC, manifest_hash ASC
               LIMIT ?3 OFFSET ?4"#,
            vec![
                SqlValue::Text(organization_id.to_owned()),
                SqlValue::Text(KEK_LEVEL_OBJECT_KIND.to_owned()),
                SqlValue::Integer(page_size),
                SqlValue::Integer(page_offset),
            ],
        )?;
        let fetched = i64::try_from(res.rows.len()).unwrap_or(0);
        for row in &res.rows {
            let bundle = parse_bundle_row(row)?;
            if exclude_hashes.contains(&bundle.manifest_hash) {
                continue;
            }
            if skipped < offset {
                skipped += 1;
                continue;
            }
            out.push(bundle);
            if out.len() >= target_len {
                break;
            }
        }
        if fetched < page_size {
            break;
        }
        page_offset = page_offset.saturating_add(fetched);
    }
    Ok(out)
}
