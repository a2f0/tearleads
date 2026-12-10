//! Repository for `verified_access_manifest_bundles` (LRU-bounded verified
//! manifest & container KEK-level citation cache).

use std::collections::{BTreeMap, BTreeSet};

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, req_i64, req_text, run_in_savepoint,
};

/// Maximum number of retained verified manifest bundles before LRU eviction.
pub const MAX_VERIFIED_MANIFEST_BUNDLES: usize = 1024;

/// Special `object_kind` used for cached container KEK-level bundles (at most
/// one retained per container `object_id`).
pub const KEK_LEVEL_OBJECT_KIND: &str = "container-kek-level";

/// Persisted bundle row in `verified_access_manifest_bundles`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedAccessManifestBundle {
    /// Content hash of the manifest (primary key).
    pub manifest_hash: String,
    /// Owning organization id.
    pub organization_id: String,
    /// Object kind (`"container"`, `"document"`, or [`KEK_LEVEL_OBJECT_KIND`]).
    pub object_kind: String,
    /// Object id.
    pub object_id: String,
    /// Access epoch.
    pub epoch: i64,
    /// Serialized verified bundle JSON.
    pub bundle_json: String,
    /// Canonical SHA-256 digest of the bundle payload (used for CAS & dedup).
    pub bundle_digest: String,
    /// ISO-8601 timestamp when last verified/touched.
    pub verified_at: String,
}

/// Header summary returned for cached container KEK-level bundles.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedKekLevelHeader {
    /// Manifest hash.
    pub manifest_hash: String,
    /// Container id (`object_id`).
    pub container_id: String,
    /// Access epoch.
    pub epoch: i64,
    /// Bundle digest.
    pub bundle_digest: String,
    /// ISO-8601 verified timestamp.
    pub verified_at: String,
}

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

/// Touch-first upserts verified manifest bundles into `verified_access_manifest_bundles`,
/// supersedes older KEK-level rows per container, and prunes oldest rows beyond
/// [`MAX_VERIFIED_MANIFEST_BUNDLES`] when any new bundle was inserted.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn write_verified_manifest_bundles<S: StoragePort + ?Sized>(
    storage: &mut S,
    bundles: &[VerifiedAccessManifestBundle],
    verified_at: &str,
) -> Result<(), RepoError> {
    write_verified_manifest_bundles_with_cap(
        storage,
        bundles,
        verified_at,
        MAX_VERIFIED_MANIFEST_BUNDLES,
    )
}

fn load_existing_bundle_digests<S: StoragePort + ?Sized>(
    tx: &mut S,
    hashes: &[&str],
) -> Result<BTreeMap<String, String>, RepoError> {
    let mut existing_digests = BTreeMap::new();
    for chunk in hashes.chunks(SQLITE_IN_BATCH_SIZE) {
        let placeholders = in_placeholders(1, chunk.len());
        let existing_res = exec_sql(
            tx,
            &format!(
                r#"SELECT manifest_hash, bundle_digest
                   FROM "verified_access_manifest_bundles"
                   WHERE manifest_hash IN ({placeholders})"#
            ),
            chunk
                .iter()
                .map(|h| SqlValue::Text((*h).to_owned()))
                .collect(),
        )?;
        for row in &existing_res.rows {
            let hash = req_text(row, "verified_access_manifest_bundles", "manifest_hash")?;
            let digest = req_text(row, "verified_access_manifest_bundles", "bundle_digest")?;
            existing_digests.insert(hash, digest);
        }
    }
    Ok(existing_digests)
}

fn evict_excess_verified_manifests<S: StoragePort + ?Sized>(
    tx: &mut S,
    max_bundles: usize,
) -> Result<(), RepoError> {
    let count_res = exec_sql(
        tx,
        r#"SELECT COUNT(*) AS total FROM "verified_access_manifest_bundles""#,
        Vec::new(),
    )?;
    let total = count_res
        .rows
        .first()
        .map(|r| req_i64(r, "verified_access_manifest_bundles", "total"))
        .transpose()?
        .unwrap_or(0);
    let cap_i64 = i64::try_from(max_bundles).unwrap_or(i64::MAX);
    if total > cap_i64 {
        let excess = total - cap_i64;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "verified_access_manifest_bundles"
               WHERE manifest_hash IN (
                 SELECT manifest_hash
                 FROM "verified_access_manifest_bundles"
                 ORDER BY verified_at ASC, manifest_hash ASC
                 LIMIT ?1
               )"#,
            vec![SqlValue::Integer(excess)],
        )?;
    }
    Ok(())
}

fn dedupe_and_collapse_bundles(
    bundles: &[VerifiedAccessManifestBundle],
) -> Result<BTreeMap<&str, &VerifiedAccessManifestBundle>, RepoError> {
    let mut by_hash: BTreeMap<&str, &VerifiedAccessManifestBundle> = BTreeMap::new();
    for bundle in bundles {
        if bundle.manifest_hash.is_empty()
            || bundle.organization_id.is_empty()
            || bundle.object_kind.is_empty()
            || bundle.object_id.is_empty()
        {
            return Err(RepoError::InvalidInput(
                "verified manifest bundle requires non-empty identifiers".to_owned(),
            ));
        }
        by_hash.insert(bundle.manifest_hash.as_str(), bundle);
    }
    let mut winning_kek_per_container: BTreeMap<&str, (i64, usize, &str)> = BTreeMap::new();
    for (idx, bundle) in bundles.iter().enumerate() {
        if bundle.object_kind == KEK_LEVEL_OBJECT_KIND {
            // Keep highest epoch; on equal epoch keep the last one seen (matches TS).
            let candidate = (bundle.epoch, idx, bundle.manifest_hash.as_str());
            winning_kek_per_container
                .entry(bundle.object_id.as_str())
                .and_modify(|best| {
                    if (candidate.0, candidate.1) >= (best.0, best.1) {
                        *best = candidate;
                    }
                })
                .or_insert(candidate);
        }
    }
    Ok(by_hash
        .into_iter()
        .filter(|&(hash, bundle)| {
            bundle.object_kind != KEK_LEVEL_OBJECT_KIND
                || winning_kek_per_container
                    .get(bundle.object_id.as_str())
                    .is_some_and(|&(_, _, win_hash)| win_hash == hash)
        })
        .collect())
}

/// Same as [`write_verified_manifest_bundles`] with an explicit LRU capacity
/// cap (primarily for deterministic testing).
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn write_verified_manifest_bundles_with_cap<S: StoragePort + ?Sized>(
    storage: &mut S,
    bundles: &[VerifiedAccessManifestBundle],
    verified_at: &str,
    max_bundles: usize,
) -> Result<(), RepoError> {
    if bundles.is_empty() {
        return Ok(());
    }
    if verified_at.is_empty() || max_bundles == 0 {
        return Err(RepoError::InvalidInput(
            "verified_at must be non-empty and max_bundles must be positive".to_owned(),
        ));
    }
    let deduped = dedupe_and_collapse_bundles(bundles)?;

    run_in_savepoint(storage, "write_verified_manifests", |tx| {
        let hashes: Vec<&str> = deduped.keys().copied().collect();
        let existing_digests = load_existing_bundle_digests(tx, &hashes)?;

        let mut inserted_any = false;
        let mut superseded_kek_levels: Vec<(&str, &str)> = Vec::new();
        for (hash, bundle) in &deduped {
            match existing_digests.get(*hash) {
                Some(stored_digest) if stored_digest == &bundle.bundle_digest => {
                    // Touch-first: keep existing JSON payload untouched, only bump verified_at.
                    let _ = exec_sql(
                        tx,
                        r#"UPDATE "verified_access_manifest_bundles"
                           SET verified_at = ?1
                           WHERE manifest_hash = ?2"#,
                        vec![
                            SqlValue::Text(verified_at.to_owned()),
                            SqlValue::Text((*hash).to_owned()),
                        ],
                    )?;
                }
                existing_opt => {
                    if existing_opt.is_none() {
                        inserted_any = true;
                    }
                    let _ = exec_sql(
                        tx,
                        r#"INSERT INTO "verified_access_manifest_bundles"
                             (manifest_hash, organization_id, object_kind, object_id,
                              epoch, bundle_json, bundle_digest, verified_at)
                           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                           ON CONFLICT (manifest_hash) DO UPDATE SET
                             organization_id = excluded.organization_id,
                             object_kind = excluded.object_kind,
                             object_id = excluded.object_id,
                             epoch = excluded.epoch,
                             bundle_json = excluded.bundle_json,
                             bundle_digest = excluded.bundle_digest,
                             verified_at = excluded.verified_at"#,
                        vec![
                            SqlValue::Text(bundle.manifest_hash.clone()),
                            SqlValue::Text(bundle.organization_id.clone()),
                            SqlValue::Text(bundle.object_kind.clone()),
                            SqlValue::Text(bundle.object_id.clone()),
                            SqlValue::Integer(bundle.epoch),
                            SqlValue::Text(bundle.bundle_json.clone()),
                            SqlValue::Text(bundle.bundle_digest.clone()),
                            SqlValue::Text(verified_at.to_owned()),
                        ],
                    )?;
                    if bundle.object_kind == KEK_LEVEL_OBJECT_KIND {
                        superseded_kek_levels
                            .push((bundle.object_id.as_str(), bundle.manifest_hash.as_str()));
                    }
                }
            }
        }

        // At most one KEK-level citation per container object_id.
        for (object_id, keep_hash) in superseded_kek_levels {
            let _ = exec_sql(
                tx,
                r#"DELETE FROM "verified_access_manifest_bundles"
                   WHERE object_kind = ?1
                     AND object_id = ?2
                     AND manifest_hash != ?3"#,
                vec![
                    SqlValue::Text(KEK_LEVEL_OBJECT_KIND.to_owned()),
                    SqlValue::Text(object_id.to_owned()),
                    SqlValue::Text(keep_hash.to_owned()),
                ],
            )?;
        }

        if inserted_any {
            evict_excess_verified_manifests(tx, max_bundles)?;
        }
        Ok(())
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
    } else {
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
    };
    res.rows.iter().map(parse_bundle_row).collect()
}

/// CAS-deletes held manifest bundles whose `(manifest_hash, bundle_digest)` still
/// match, preventing eviction of a newer concurrently verified copy.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn drop_held_manifest_bundles_matching_digest<S: StoragePort + ?Sized>(
    storage: &mut S,
    pairs: &[(String, String)],
) -> Result<u64, RepoError> {
    if pairs.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "drop_manifest_cas", |tx| {
        let mut dropped = 0_u64;
        for (manifest_hash, bundle_digest) in pairs {
            let res = exec_sql(
                tx,
                r#"DELETE FROM "verified_access_manifest_bundles"
                   WHERE manifest_hash = ?1 AND bundle_digest = ?2"#,
                vec![
                    SqlValue::Text(manifest_hash.clone()),
                    SqlValue::Text(bundle_digest.clone()),
                ],
            )?;
            dropped = dropped.saturating_add(res.rows_affected);
        }
        Ok(dropped)
    })
}

/// Unconditionally deletes damaged manifest bundles by `manifest_hash`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn drop_manifest_bundles_by_hashes<S: StoragePort + ?Sized>(
    storage: &mut S,
    hashes: &[String],
) -> Result<u64, RepoError> {
    if hashes.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "drop_manifests_by_hashes", |tx| {
        let mut deleted = 0_u64;
        for chunk in hashes.chunks(SQLITE_IN_BATCH_SIZE) {
            let placeholders = in_placeholders(1, chunk.len());
            let res = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "verified_access_manifest_bundles"
                       WHERE manifest_hash IN ({placeholders})"#
                ),
                chunk.iter().map(|h| SqlValue::Text(h.clone())).collect(),
            )?;
            deleted = deleted.saturating_add(res.rows_affected);
        }
        Ok(deleted)
    })
}

/// Deletes all cached manifest bundles for `organization_id` (used on remote reset).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_manifest_bundles_for_organization<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "verified_access_manifest_bundles" WHERE organization_id = ?1"#,
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    Ok(res.rows_affected)
}
