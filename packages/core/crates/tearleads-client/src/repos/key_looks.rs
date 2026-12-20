//! Repository for `organization_key_looks`.

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, req_i64, req_text};

/// The last finished look at the member keys of one organization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationKeyLook {
    /// When the look finished, in milliseconds since the Unix epoch.
    pub looked_at_ms: i64,
    /// Cursor of the organization's read model at that time.
    pub feed_cursor: String,
    /// What the install knew without a request and could act on, as a JSON array.
    pub reasons_json: String,
    /// The groups that kept their keys, as a JSON array.
    pub refusals_json: String,
    /// How many looks in a row ended with a refusal.
    pub refused_times: i64,
}

const TABLE: &str = "organization_key_looks";

fn key_bindings(organization_id: &str, user_id: &str) -> Vec<SqlValue> {
    vec![
        SqlValue::Text(organization_id.to_owned()),
        SqlValue::Text(user_id.to_owned()),
    ]
}

/// Reads the last finished look of `user_id` at `organization_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_organization_key_look<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    user_id: &str,
) -> Result<Option<OrganizationKeyLook>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT looked_at_ms, feed_cursor, reasons_json, refusals_json, refused_times
           FROM "organization_key_looks"
           WHERE organization_id = ?1 AND user_id = ?2"#,
        key_bindings(organization_id, user_id),
    )?;
    res.rows
        .first()
        .map(|row| {
            Ok(OrganizationKeyLook {
                looked_at_ms: req_i64(row, TABLE, "looked_at_ms")?,
                feed_cursor: req_text(row, TABLE, "feed_cursor")?,
                reasons_json: req_text(row, TABLE, "reasons_json")?,
                refusals_json: req_text(row, TABLE, "refusals_json")?,
                refused_times: req_i64(row, TABLE, "refused_times")?,
            })
        })
        .transpose()
}

/// Records a finished look in place of the one before.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_organization_key_look<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    user_id: &str,
    look: &OrganizationKeyLook,
) -> Result<(), RepoError> {
    let mut bindings = key_bindings(organization_id, user_id);
    bindings.extend([
        SqlValue::Integer(look.looked_at_ms),
        SqlValue::Text(look.feed_cursor.clone()),
        SqlValue::Text(look.reasons_json.clone()),
        SqlValue::Text(look.refusals_json.clone()),
        SqlValue::Integer(look.refused_times),
    ]);
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "organization_key_looks"
             (organization_id, user_id, looked_at_ms, feed_cursor, reasons_json,
              refusals_json, refused_times)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT (organization_id, user_id) DO UPDATE SET
             looked_at_ms = excluded.looked_at_ms,
             feed_cursor = excluded.feed_cursor,
             reasons_json = excluded.reasons_json,
             refusals_json = excluded.refusals_json,
             refused_times = excluded.refused_times"#,
        bindings,
    )?;
    Ok(())
}
