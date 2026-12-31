//! Repository for `organization_presentation_denials`.

use crate::ports::{SqlValue, StoragePort};

use super::org_read_model_types::OrgPresentationProjection;
use super::{RepoError, exec_sql, run_in_savepoint};

/// Records or updates `organization_presentation_denials` for `(organization_id, requester_user_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_org_presentation_denials<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
    projections: &[OrgPresentationProjection],
    denied_at: &str,
) -> Result<(), RepoError> {
    if projections.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "record_org_denials", |tx| {
        for proj in projections {
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "organization_presentation_denials"
                     (organization_id, requester_user_id, projection, denied_at)
                   VALUES (?1, ?2, ?3, ?4)
                   ON CONFLICT (organization_id, requester_user_id, projection) DO UPDATE SET
                     denied_at = excluded.denied_at"#,
                vec![
                    SqlValue::Text(organization_id.to_owned()),
                    SqlValue::Text(requester_user_id.to_owned()),
                    SqlValue::Text(proj.as_str().to_owned()),
                    SqlValue::Text(denied_at.to_owned()),
                ],
            )?;
        }
        Ok(())
    })
}

/// Returns `true` if a denial is recorded for `(organization_id, requester_user_id, projection)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn has_org_presentation_denial<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
    projection: OrgPresentationProjection,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "organization_presentation_denials"
           WHERE organization_id = ?1
             AND requester_user_id = ?2
             AND projection = ?3
           LIMIT 1"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(requester_user_id.to_owned()),
            SqlValue::Text(projection.as_str().to_owned()),
        ],
    )?;
    Ok(!res.rows.is_empty())
}

/// Clears a recorded denial for `(organization_id, requester_user_id, projection)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_org_presentation_denial<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
    projection: OrgPresentationProjection,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "organization_presentation_denials"
           WHERE organization_id = ?1
             AND requester_user_id = ?2
             AND projection = ?3"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(requester_user_id.to_owned()),
            SqlValue::Text(projection.as_str().to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}
