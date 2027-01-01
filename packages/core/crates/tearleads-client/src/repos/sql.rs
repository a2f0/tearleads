//! Statement helpers shared by the repositories: run, read rows, and bind.

use crate::ports::{SqlQuery, SqlQueryResult, SqlRow, SqlValue, StoragePort};

use super::{RepoError, SQLITE_IN_BATCH_SIZE, in_placeholders};

/// Decodes one row, refusing it as a corrupt row when a column does not fit.
pub(crate) type DecodeRow<T> = fn(&SqlRow) -> Result<T, RepoError>;

#[inline(never)]
pub(crate) fn exec_sql<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<SqlQueryResult, RepoError> {
    Ok(storage.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings,
    })?)
}

/// Runs a statement whose result is not needed.
pub(crate) fn run_sql<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<(), RepoError> {
    exec_sql(storage, sql, bindings).map(|_| ())
}

/// Runs a statement and tells whether it changed any row.
pub(crate) fn exec_changed<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<bool, RepoError> {
    Ok(exec_sql(storage, sql, bindings)?.rows_affected > 0)
}

/// Tells whether a query returns any row.
pub(crate) fn row_exists<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<bool, RepoError> {
    Ok(!exec_sql(storage, sql, bindings)?.rows.is_empty())
}

/// Decodes the first row of a query, if it returns one.
pub(crate) fn query_first<S: StoragePort + ?Sized, T>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
    decode: DecodeRow<T>,
) -> Result<Option<T>, RepoError> {
    let res = exec_sql(storage, sql, bindings)?;
    res.rows.first().map(decode).transpose()
}

/// Decodes every row of a query, stopping at the first corrupt one.
pub(crate) fn query_all<S: StoragePort + ?Sized, T>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
    decode: DecodeRow<T>,
) -> Result<Vec<T>, RepoError> {
    let res = exec_sql(storage, sql, bindings)?;
    res.rows.iter().map(decode).collect()
}

/// Binds each string as one `TEXT` value, in order.
#[inline(never)]
pub(crate) fn text_binds(values: &[&str]) -> Vec<SqlValue> {
    values
        .iter()
        .map(|value| SqlValue::Text((*value).to_owned()))
        .collect()
}

/// Splits `ids` into batches that fit one `IN (...)` list. Each item holds the
/// placeholders of the list and the values to bind: `leading`, then the batch.
pub(crate) fn in_batches<'a, I: AsRef<str>>(
    leading: &'a [&'a str],
    ids: &'a [I],
) -> impl Iterator<Item = (String, Vec<SqlValue>)> + 'a {
    ids.chunks(SQLITE_IN_BATCH_SIZE).map(move |batch| {
        let mut bindings = text_binds(leading);
        bindings.extend(
            batch
                .iter()
                .map(|id| SqlValue::Text(id.as_ref().to_owned())),
        );
        (in_placeholders(leading.len() + 1, batch.len()), bindings)
    })
}
