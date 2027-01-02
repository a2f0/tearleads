//! Statements that write a row in place of the one with the same key.

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, in_placeholders, run_sql};

/// The statement that writes `columns` of one row, whose values are bound in
/// that order. `insert` is `INSERT`, `INSERT OR IGNORE` or `INSERT OR REPLACE`,
/// and `clauses` is what follows the values.
#[inline(never)]
pub(crate) fn insert_sql(insert: &str, table: &str, columns: &str, clauses: &str) -> String {
    let values = in_placeholders(1, columns.split(", ").count());
    format!(r#"{insert} INTO "{table}" ({columns}) VALUES ({values}) {clauses}"#)
}

/// What follows the values of an `INSERT` of `columns` that overwrites the row
/// with the same `key`: every column takes its new value, except the key and
/// those in `kept`.
///
/// A debug build refuses a `key` or `kept` that names a column which is not in
/// `columns`: the column that was meant would be overwritten.
#[inline(never)]
pub(crate) fn overwrite_clause(columns: &str, key: &str, kept: &str) -> String {
    let fixed: Vec<&str> = [key, kept]
        .into_iter()
        .filter(|names| !names.is_empty())
        .flat_map(|names| names.split(", "))
        .collect();
    debug_assert!(
        fixed
            .iter()
            .all(|name| columns.split(", ").any(|column| column == *name)),
        "{fixed:?} are not all in {columns}"
    );
    let taken: Vec<String> = columns
        .split(", ")
        .filter(|column| !fixed.contains(column))
        .map(|column| format!("{column} = excluded.{column}"))
        .collect();
    let taken = taken.join(", ");
    format!("ON CONFLICT ({key}) DO UPDATE SET {taken}")
}

/// The statement of [`upsert`].
pub(crate) fn upsert_sql(table: &str, columns: &str, key: &str) -> String {
    insert_sql(
        "INSERT",
        table,
        columns,
        &overwrite_clause(columns, key, ""),
    )
}

/// Writes `columns` of one row, over the row with the same `key` if there is
/// one. `bindings` are the values of `columns`, in their order.
pub(crate) fn upsert<S: StoragePort + ?Sized>(
    storage: &mut S,
    table: &str,
    columns: &str,
    key: &str,
    bindings: Vec<SqlValue>,
) -> Result<(), RepoError> {
    run_sql(storage, &upsert_sql(table, columns, key), bindings)
}

#[cfg(test)]
mod tests {
    use super::{overwrite_clause, upsert_sql};

    #[test]
    fn an_upsert_sets_every_column_but_the_key() {
        assert_eq!(
            upsert_sql("items", "id, owner, size, note", "id, owner"),
            r#"INSERT INTO "items" (id, owner, size, note) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (id, owner) DO UPDATE SET size = excluded.size, note = excluded.note"#
        );
    }

    #[test]
    fn a_column_is_told_apart_from_one_whose_name_contains_it() {
        assert_eq!(
            overwrite_clause("id, local_id, id_note", "id", ""),
            "ON CONFLICT (id) DO UPDATE SET local_id = excluded.local_id, id_note = excluded.id_note"
        );
    }

    #[test]
    fn a_kept_column_is_not_overwritten() {
        assert_eq!(
            overwrite_clause("id, size, created_at, updated_at", "id", "created_at"),
            "ON CONFLICT (id) DO UPDATE SET size = excluded.size, updated_at = excluded.updated_at"
        );
    }

    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "are not all in id, size, created_at")]
    fn a_kept_column_that_is_misspelled_is_refused() {
        let _ = overwrite_clause("id, size, created_at", "id", "create_at");
    }
}
