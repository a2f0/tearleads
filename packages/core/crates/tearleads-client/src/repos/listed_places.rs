//! Where an unsigned listing shows a folder, if its newest verified head says otherwise.
//!
//! A row stays until a verified head names the listed parent, or a later listing agrees with the
//! head. Meanwhile the folder stays in its signed place, and somebody may have moved it.

use tearleads_core::canonical::{StringMap, StringSet};

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::container_access::normalize_effective_access_level;
use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_text};

const LISTED: &str = "container_listed_places";
const SIGNED: &str = "container_signed_places";

/// Compares where a listing shows a folder with its signed place, and keeps a difference.
/// Returns the signed parent if there is one.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn compare_listed_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    listed_parent_id: Option<&str>,
) -> Result<Option<Option<String>>, RepoError> {
    let sql = "SELECT id,parent_id FROM container_signed_places WHERE id=?1";
    let signed = read_places(storage, "container_signed_places", sql, Some(container_id))?.pop();
    let Some((_, signed)) = signed else {
        return Ok(None);
    };
    if signed.as_deref() == listed_parent_id {
        forget_listed_place(storage, container_id, listed_parent_id, true)?;
        return Ok(None);
    }
    let _ = exec_sql(
        storage,
        "INSERT OR REPLACE INTO container_listed_places(id,parent_id) VALUES(?1,?2)",
        vec![
            SqlValue::Text(container_id.to_owned()),
            opt_text_bind(listed_parent_id),
        ],
    )?;
    Ok(Some(signed))
}

/// Settles where the folder was listed: if that is `parent_id`, or `anywhere`.
pub(super) fn forget_listed_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    parent_id: Option<&str>,
    anywhere: bool,
) -> Result<(), RepoError> {
    let sql = "DELETE FROM container_listed_places WHERE id=?1 AND (?3 OR parent_id IS ?2)";
    let bindings = vec![
        SqlValue::Text(container_id.to_owned()),
        opt_text_bind(parent_id),
        SqlValue::Integer(i64::from(anywhere)),
    ];
    exec_sql(storage, sql, bindings).map(drop)
}

/// The parent that a listing gave the folder, if its signed head does not. The outer `None`
/// means that nothing is in doubt, and the inner one that the folder was listed as a root.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_listed_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<Option<String>>, RepoError> {
    let sql = "SELECT id,parent_id FROM container_listed_places WHERE id=?1";
    let found = read_places(storage, LISTED, sql, Some(container_id))?.pop();
    Ok(found.map(|(_, parent_id)| parent_id))
}

/// Every folder that was listed outside its signed place, with the listed parent.
pub(super) fn list_listed_places<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringMap<Option<String>>, RepoError> {
    let sql = "SELECT id,parent_id FROM container_listed_places";
    Ok(StringMap::from_iter(read_places(
        storage, LISTED, sql, None,
    )?))
}

/// The folders that were listed outside their signed places, with all folders in them.
/// Somebody can have moved them, and what is deleted for good before that is read cannot be
/// brought back.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_folders_in_doubt<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringSet, RepoError> {
    let sql = "WITH RECURSIVE d(id) AS (SELECT id FROM container_listed_places UNION SELECT c.id FROM containers c JOIN d ON c.parent_id=d.id) SELECT id,NULL parent_id FROM d";
    let found = read_places(storage, LISTED, sql, None)?;
    Ok(StringSet::from_iter(found.into_iter().map(|(id, _)| id)))
}

fn read_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    table: &'static str,
    sql: &str,
    container_id: Option<&str>,
) -> Result<Vec<(String, Option<String>)>, RepoError> {
    let place = |row: &SqlRow| {
        Ok((
            req_text(row, table, "id")?,
            opt_text(row, table, "parent_id")?,
        ))
    };
    let bindings = container_id.map(|id| SqlValue::Text(id.to_owned()));
    let found = exec_sql(storage, sql, bindings.into_iter().collect())?;
    found.rows.iter().map(place).collect()
}

/// Caller's verified direct grant on one container from its signed head.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignedDirectAccess {
    /// Verified that the caller has no direct grant on this container (access is inherited).
    Inherited,
    /// Verified direct grant (`read`, `write`, `admin`) on this container itself.
    Direct(&'static str),
    /// Direct grant not recorded separately; treat conservatively on ancestor downgrades.
    Unknown,
}

impl SignedDirectAccess {
    /// Converts an optional direct grant level from `container_path_access` into
    /// [`SignedDirectAccess::Inherited`] (`None`) or [`SignedDirectAccess::Direct`] (`Some`).
    #[must_use]
    pub fn from_option(level: Option<&str>) -> Self {
        match level {
            Some(raw) => Self::Direct(normalize_effective_access_level(raw)),
            None => Self::Inherited,
        }
    }

    fn to_sql_value(self) -> SqlValue {
        match self {
            Self::Inherited => SqlValue::Text(String::new()),
            Self::Direct(level) => SqlValue::Text(level.to_owned()),
            Self::Unknown => SqlValue::Null,
        }
    }

    fn from_stored(raw: Option<&str>) -> Self {
        match raw {
            None => Self::Unknown,
            Some("") => Self::Inherited,
            Some(level) => Self::Direct(normalize_effective_access_level(level)),
        }
    }
}

/// Verified signed place and access metadata for one container.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct SignedAccessInfo {
    pub(super) parent_id: Option<String>,
    pub(super) effective: &'static str,
    pub(super) direct: SignedDirectAccess,
}

struct SignedAccessRow {
    signed: Option<&'static str>,
    listed: Option<&'static str>,
}

fn read_signed_access_row<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<SignedAccessRow>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT effective_access_level, listed_access_level
           FROM "container_signed_places" WHERE id = ?1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let signed = opt_text(row, SIGNED, "effective_access_level")?
        .map(|s| normalize_effective_access_level(&s));
    let listed =
        opt_text(row, SIGNED, "listed_access_level")?.map(|s| normalize_effective_access_level(&s));
    Ok(Some(SignedAccessRow { signed, listed }))
}

/// Records the caller's cryptographically verified `effective_access_level`
/// (`read`, `write`, `admin`) and optional direct grant state on an existing
/// `container_signed_places` row, settling any matching `listed_access_level`
/// discrepancy. Passing [`SignedDirectAccess::Unknown`] clears
/// `direct_access_level` to `NULL` so ancestor downgrades are handled
/// conservatively.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_signed_access_level<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    effective_access_level: &str,
    direct_access: SignedDirectAccess,
) -> Result<(), RepoError> {
    let level = normalize_effective_access_level(effective_access_level);
    let direct_val = direct_access.to_sql_value();
    let _ = exec_sql(
        storage,
        r#"UPDATE "container_signed_places"
           SET effective_access_level = ?2,
               direct_access_level = ?3,
               listed_access_level = CASE
                   WHEN listed_access_level = ?2 THEN NULL
                   ELSE listed_access_level
               END
           WHERE id = ?1
             AND (effective_access_level IS NOT ?2
                  OR direct_access_level IS NOT ?3
                  OR listed_access_level = ?2)"#,
        vec![
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Text(level.to_owned()),
            direct_val,
        ],
    )?;
    Ok(())
}

/// Compares a listing's `effectiveAccessLevel` with the folder's verified
/// signed access level and keeps any discrepancy in `listed_access_level`.
/// Returns `Some(signed_level)` when the listing disagrees with the signed
/// level, or `None` when they match or no signed access level is known yet.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn compare_listed_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    listed_access_level: &str,
) -> Result<Option<&'static str>, RepoError> {
    let Some(SignedAccessRow {
        signed: Some(signed),
        listed: prev_listed,
    }) = read_signed_access_row(storage, container_id)?
    else {
        return Ok(None);
    };
    let listed = normalize_effective_access_level(listed_access_level);
    if signed == listed {
        if prev_listed.is_some() {
            let _ = exec_sql(
                storage,
                r#"UPDATE "container_signed_places" SET listed_access_level = NULL WHERE id = ?1"#,
                vec![SqlValue::Text(container_id.to_owned())],
            )?;
        }
        return Ok(None);
    }
    if prev_listed != Some(listed) {
        let _ = exec_sql(
            storage,
            r#"UPDATE "container_signed_places" SET listed_access_level = ?2 WHERE id = ?1"#,
            vec![
                SqlValue::Text(container_id.to_owned()),
                SqlValue::Text(listed.to_owned()),
            ],
        )?;
    }
    Ok(Some(signed))
}

/// Returns the differing `effectiveAccessLevel` claimed by an unsigned listing
/// for `container_id`, if its verified signed path has not confirmed it yet.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_listed_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<&'static str>, RepoError> {
    Ok(read_signed_access_row(storage, container_id)?.and_then(|row| row.listed))
}

/// Returns the verified signed `effective_access_level` stored for `container_id`, if any.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_signed_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<&'static str>, RepoError> {
    Ok(read_signed_access_row(storage, container_id)?.and_then(|row| row.signed))
}

/// Whether a swept `effectiveAccessLevel` for `container_id` says nothing new
/// relative to its verified signed access level and any already-recorded
/// `listed_access_level` discrepancy.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn is_listed_access_known<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    listed_access_level: &str,
) -> Result<bool, RepoError> {
    let Some(SignedAccessRow {
        signed: Some(signed),
        listed: prev_listed,
    }) = read_signed_access_row(storage, container_id)?
    else {
        return Ok(true);
    };
    let listed = normalize_effective_access_level(listed_access_level);
    Ok(prev_listed.map_or(signed == listed, |prev| prev == listed))
}

/// Lists synced containers with an unsettled `listed_access_level` discrepancy
/// and a non-empty `metadata_document_id`, filtered by `parent_id` (`Some(pid)`
/// for direct children, `None` for every matching container) and optional
/// `organization_id`, as `(container_id, metadata_document_id, organization_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_containers_with_listed_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: Option<&str>,
    organization_id: Option<&str>,
) -> Result<Vec<(String, String, String)>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT c.id, c.metadata_document_id, c.organization_id
           FROM "container_signed_places" s
           INNER JOIN "containers" c ON c.id = s.id
           WHERE s.listed_access_level IS NOT NULL
             AND c.server_created_at IS NOT NULL
             AND c.metadata_document_id IS NOT NULL
             AND c.metadata_document_id <> ''
             AND (?1 IS NULL OR c.parent_id = ?1)
             AND (?2 IS NULL OR c.organization_id = ?2)
           ORDER BY c.id ASC"#,
        vec![opt_text_bind(parent_id), opt_text_bind(organization_id)],
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok((
                req_text(row, "containers", "id")?,
                req_text(row, "containers", "metadata_document_id")?,
                req_text(row, "containers", "organization_id")?,
            ))
        })
        .collect()
}

/// Lists every verified signed place and access entry keyed by container ID.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub(super) fn list_signed_access_info<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringMap<SignedAccessInfo>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT id, parent_id, effective_access_level, direct_access_level
           FROM "container_signed_places"
           WHERE effective_access_level IS NOT NULL"#,
        Vec::new(),
    )?;
    let mut out = StringMap::new();
    for row in &res.rows {
        let id = req_text(row, SIGNED, "id")?;
        let parent_id = opt_text(row, SIGNED, "parent_id")?;
        let raw_eff = req_text(row, SIGNED, "effective_access_level")?;
        let direct = SignedDirectAccess::from_stored(
            opt_text(row, SIGNED, "direct_access_level")?.as_deref(),
        );
        let _ = out.insert(
            id,
            SignedAccessInfo {
                parent_id,
                effective: normalize_effective_access_level(&raw_eff),
                direct,
            },
        );
    }
    Ok(out)
}
