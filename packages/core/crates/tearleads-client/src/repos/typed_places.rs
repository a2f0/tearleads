//! Where unsent work was written, and whether it may go to where the folder is signed.
//!
//! Nothing signs a folder listing, so the server can show a folder in another place than its
//! signed one. What a user writes belongs to the place that the device showed then. It goes to
//! another place only if nobody can read it there who could not read it in the old one.
//!
//! People and groups count as the signed heads name them, on every folder of a path. A group
//! that the old path does not name is somebody new: its members are not looked up. A folder of
//! the old path whose head was never verified here names nobody, so in doubt the work waits.
//!
//! Work written while the note is shown in Recovery (no shown folder) records an author-only
//! sentinel (`container_id = ''`, `path = '/'`), and a later edit while unsent work remains
//! narrows existing consent against what is shown now so neither edit leaves without consent.

use crate::ports::{SqlValue, StoragePort};

use super::listed_places::forget_listed_place;
use super::typed_places_sql::{
    CHOOSE_FOLDER_PLACE_PARTS, CHOOSE_FOLDERS_PARTS, CLEAR_HELD_PLACE_SQL, CONFIRM_HELD_PLACE_SQL,
    DEL_TYPED_PARTS, HAS_HELD_PLACE_SQL, UNSENT_BY_P1, WAITS_SELECT_SQL, delete_recovery_sentinel,
    ensure_recovery_sentinel, exec_parts, insert_shown_places, narrow_shown_places,
};
pub(super) use super::typed_places_sql::{SHOWN_FOLDERS, SHOWN_PLACES_CTE, SHOWN_PLACES_TAIL};
use super::{RepoError, exec_sql, opt_text_bind, run_in_savepoint};

const DOCUMENTS: &str = "documents";
const ONE_DOCUMENT_WORK: &str = "SELECT ?1 k,?2 l";

fn document(app_kind: &str, local_id: &str) -> Vec<SqlValue> {
    vec![
        SqlValue::Text(app_kind.to_owned()),
        SqlValue::Text(local_id.to_owned()),
    ]
}

#[inline]
fn with_arg(mut bindings: Vec<SqlValue>, arg: &str) -> Vec<SqlValue> {
    bindings.push(SqlValue::Text(arg.to_owned()));
    bindings
}

/// Appends `value` with JSON string escaping (without surrounding quotes).
#[inline(never)]
pub fn push_json_escaped(out: &mut String, value: &str) {
    let hex = |n: u8| if n < 10 { b'0' + n } else { b'a' + n - 10 };
    let mut start = 0;
    for (i, &b) in value.as_bytes().iter().enumerate() {
        if b == b'"' || b == b'\\' || b < 0x20 {
            if let Some(chunk) = value.get(start..i) {
                out.push_str(chunk);
            }
            if b < 0x20 {
                let esc = [b'\\', b'u', b'0', b'0', hex(b >> 4), hex(b & 0xf)];
                out.push_str(std::str::from_utf8(&esc).unwrap_or(""));
            } else {
                out.push('\\');
                out.push(b as char);
            }
            start = i + 1;
        }
    }
    if let Some(tail) = value.get(start..) {
        out.push_str(tail);
    }
}

pub(super) fn encode_json_string_array(values: &[&str]) -> String {
    let mut out = String::from("[");
    for (idx, value) in values.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push('"');
        push_json_escaped(&mut out, value);
        out.push('"');
    }
    out.push(']');
    out
}

/// Keeps the place and the readers of a folder from its newest verified head. `readers` is a
/// JSON array of `<subject type>:<subject id>`. The head settles a listing that showed the
/// folder there.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_signed_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    parent_id: Option<&str>,
    readers: &str,
) -> Result<(), RepoError> {
    if container_id.is_empty()
        || container_id.contains('/')
        || parent_id.is_some_and(|p| p.is_empty() || p.contains('/'))
    {
        return Err(RepoError::InvalidInput(
            "signed place container id cannot be empty or contain '/'".to_owned(),
        ));
    }
    let _ = exec_sql(
        storage,
        "INSERT INTO container_signed_places(id,parent_id,readers) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,readers=excluded.readers,effective_access_level=CASE WHEN parent_id IS NOT excluded.parent_id THEN NULL ELSE effective_access_level END,direct_access_level=CASE WHEN parent_id IS NOT excluded.parent_id THEN NULL ELSE direct_access_level END,listed_access_level=CASE WHEN parent_id IS NOT excluded.parent_id THEN NULL ELSE listed_access_level END WHERE parent_id IS NOT excluded.parent_id OR readers<>excluded.readers",
        vec![
            SqlValue::Text(container_id.to_owned()),
            opt_text_bind(parent_id),
            SqlValue::Text(readers.to_owned()),
        ],
    )?;
    forget_listed_place(storage, container_id, parent_id, false)
}

/// Keeps the place of a document whose next work is about to be stored.
///
/// When starting a fresh unsent batch, records every currently shown place (or the author-only
/// Recovery sentinel `('', '/')` when no folder shows the document). While unsent work remains,
/// typing on never widens consent to newly shown folders and narrows any previously recorded
/// place that is no longer shown to the intersection with the current display (falling back to
/// the author-only sentinel when nothing remains).
///
/// # Errors
/// Returns [`RepoError::Storage`].
#[inline(never)]
pub fn keep_typed_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<(), RepoError> {
    keep_typed_places_inner(storage, app_kind, local_id, true)
}

/// Preserves the already-recorded place of an existing unsent change when sync recovery
/// re-emits it into the outbox without new user input (never widening or narrowing prior
/// consent, and still recording shown places or the Recovery sentinel if none exist yet).
///
/// # Errors
/// Returns [`RepoError::Storage`].
#[inline(never)]
pub fn preserve_typed_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<(), RepoError> {
    keep_typed_places_inner(storage, app_kind, local_id, false)
}

fn keep_typed_places_inner<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    narrow_existing: bool,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "keep_typed_places", |tx| {
        exec_parts(tx, DEL_TYPED_PARTS, document(local_id, app_kind))?;
        let args = document(app_kind, local_id);
        let had_rows = !exec_sql(
            tx,
            "SELECT 1 FROM document_typed_places WHERE app_kind=?1 AND local_id=?2 LIMIT 1",
            args.clone(),
        )?
        .rows
        .is_empty();
        if had_rows {
            if narrow_existing {
                narrow_shown_places(tx, &args)?;
            }
        } else {
            insert_shown_places(tx, ONE_DOCUMENT_WORK, &args)?;
        }
        ensure_recovery_sentinel(tx, ONE_DOCUMENT_WORK, args)
    })
}

fn keep_unsent_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "keep_unsent_places", |tx| {
        let bindings = vec![SqlValue::Text(local_id.to_owned())];
        insert_shown_places(tx, UNSENT_BY_P1, &bindings)?;
        ensure_recovery_sentinel(tx, UNSENT_BY_P1, bindings)
    })
}

/// Keeps the place of a newly materialized note (recording its shown folder or the
/// author-only Recovery sentinel when unfiled, including deferred notes created without
/// a queued history update yet).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn keep_place_of_new_note<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    keep_unsent_places(storage, local_id)
}

/// Keeps the places that are shown now for the unsent work that an earlier version stored.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn keep_places_of_all_unsent_work<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), RepoError> {
    keep_unsent_places(storage, "")
}

fn document_app_kind<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<String, RepoError> {
    let res = exec_sql(
        storage,
        "SELECT app_kind FROM documents WHERE local_id=?1 AND app_kind<>'container-metadata' LIMIT 1",
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(DOCUMENTS.to_owned());
    };
    Ok(super::opt_text(row, "documents", "app_kind")?.unwrap_or_else(|| DOCUMENTS.to_owned()))
}

/// Keeps the place of a document whose pending attachment is about to be stored,
/// resolving the document's `app_kind` from `documents` (defaulting to `"documents"`).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn keep_typed_places_for_attachment<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    let app_kind = document_app_kind(storage, local_id)?;
    keep_typed_places(storage, &app_kind, local_id)
}

/// The user is about to put a note into the folders `linked`. With that they choose the places
/// where they see those that are new, while existing folders are kept if still shown (narrowed
/// otherwise) and unlinking all folders records the Recovery sentinel.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn choose_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    linked: &[&str],
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "choose_folders", |tx| {
        let app_kind = document_app_kind(tx, local_id)?;
        keep_typed_places(tx, &app_kind, local_id)?;
        let doc_args = document(&app_kind, local_id);
        let mut bindings = doc_args.clone();
        bindings.push(SqlValue::Text(encode_json_string_array(linked)));
        exec_parts(tx, CHOOSE_FOLDERS_PARTS, bindings.clone())?;
        let _ = exec_sql(
            tx,
            "DELETE FROM document_typed_places WHERE app_kind=?1 AND local_id=?2 AND container_id NOT IN (SELECT value FROM json_each(?3))",
            bindings,
        )?;
        ensure_recovery_sentinel(tx, ONE_DOCUMENT_WORK, doc_args)
    })
}

/// The user agrees with every folder in which a note is shown now.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn choose_shown_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "choose_shown_folders", |tx| {
        let app_kind = document_app_kind(tx, local_id)?;
        forget_typed_places(tx, &app_kind, local_id)?;
        keep_typed_places(tx, &app_kind, local_id)
    })
}

/// The user has moved a folder. With it they have chosen a new place for what was written in
/// it, but not for a folder between the two that is shown elsewhere by now.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn choose_folder_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "choose_folder_place", |tx| {
        exec_parts(
            tx,
            CHOOSE_FOLDER_PLACE_PARTS,
            vec![SqlValue::Text(container_id.to_owned())],
        )?;
        let meta_args = document("container-metadata", container_id);
        if delete_recovery_sentinel(tx, meta_args.clone())? {
            insert_shown_places(tx, ONE_DOCUMENT_WORK, &meta_args)?;
            ensure_recovery_sentinel(tx, ONE_DOCUMENT_WORK, meta_args)?;
        }
        Ok(())
    })
}

/// Forgets the places of a document that is removed or starts anew.
///
/// # Errors
/// Returns [`RepoError::Storage`].
#[inline(never)]
pub fn forget_typed_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        "DELETE FROM document_typed_places WHERE app_kind=?1 AND local_id=?2",
        document(app_kind, local_id),
    )?;
    Ok(())
}

/// Clears any provisional `held_path` recorded for `(app_kind, local_id)` while
/// keeping its typed `path` rows intact and deleting synthetic `path = ''` rows.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_held_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "clear_held_place", |tx| {
        let bindings = document(app_kind, local_id);
        let _ = exec_sql(
            tx,
            "DELETE FROM document_typed_places WHERE app_kind=?1 AND local_id=?2 AND path=''",
            bindings.clone(),
        )?;
        let _ = exec_sql(tx, CLEAR_HELD_PLACE_SQL, bindings)?;
        Ok(())
    })
}

fn waits_bindings(
    app_kind: &str,
    local_id: &str,
    signed: &str,
    author_user_id: &str,
) -> Vec<SqlValue> {
    let mut bindings = document(app_kind, local_id);
    bindings.push(SqlValue::Text(signed.to_owned()));
    bindings.push(SqlValue::Text(["user:", author_user_id].concat()));
    bindings
}

/// Read-only check of whether `signed` would hold unsent work, without mutating
/// or clearing any persisted `held_path` rows.
///
/// # Errors
/// Returns [`RepoError::Storage`].
#[inline(never)]
pub fn would_wait_for_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    signed: &str,
    author_user_id: &str,
) -> Result<bool, RepoError> {
    let mut sql = String::from(WAITS_SELECT_SQL);
    sql.push_str(" LIMIT 1");
    let res = exec_sql(
        storage,
        &sql,
        waits_bindings(app_kind, local_id, signed, author_user_id),
    )?;
    Ok(!res.rows.is_empty())
}

/// Whether the unsent work of a document has to wait, because somebody new could read it in
/// one of the folders that it would go to.
///
/// # Errors
/// Returns [`RepoError::Storage`].
#[inline(never)]
pub fn waits_for_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    signed: &str,
    author_user_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "waits_for_place", |tx| {
        clear_held_place(tx, app_kind, local_id)?;
        let mut sql = String::from(
            "INSERT INTO document_typed_places(app_kind,local_id,container_id,path,held_path) ",
        );
        sql.push_str(WAITS_SELECT_SQL);
        sql.push_str(
            " ON CONFLICT(app_kind,local_id,container_id) DO UPDATE SET held_path=excluded.held_path",
        );
        let held = exec_sql(
            tx,
            &sql,
            waits_bindings(app_kind, local_id, signed, author_user_id),
        )?;
        Ok(held.rows_affected > 0)
    })
}

/// The listing has changed a folder: what waits for a place in it is checked again. Returns
/// whether anything waited for one.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn recheck_places_in<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "recheck_places_in", |tx| {
        let bindings = vec![SqlValue::Text(container_id.to_owned())];
        let dropped = exec_sql(
            tx,
            "DELETE FROM document_typed_places WHERE path='' AND instr('/'||held_path,'/'||?1||'/')>0",
            bindings.clone(),
        )?;
        let waited = exec_sql(
            tx,
            "UPDATE document_typed_places SET held_path=NULL WHERE instr('/'||held_path,'/'||?1||'/')>0",
            bindings,
        )?;
        Ok(dropped.rows_affected > 0 || waited.rows_affected > 0)
    })
}

/// Whether the unsent work of `(app_kind, local_id)` (or by server `server_doc_id` when
/// `local_id` is empty) currently waits on a held signed place.
///
/// # Errors
/// Returns [`RepoError::Storage`].
#[inline(never)]
pub fn has_held_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    server_doc_id: &str,
) -> Result<bool, RepoError> {
    let bindings = with_arg(document(app_kind, local_id), server_doc_id);
    Ok(!exec_sql(storage, HAS_HELD_PLACE_SQL, bindings)?
        .rows
        .is_empty())
}

/// The user lets the work of a document go to the signed place `held_path`, which they were
/// shown. Returns `false` if it waits for another one by now.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn confirm_held_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    held_path: &str,
) -> Result<bool, RepoError> {
    let args = document(app_kind, local_id);
    let confirm_args = with_arg(args.clone(), held_path);
    run_in_savepoint(storage, "confirm_held_place", |tx| {
        let updated = exec_sql(tx, CONFIRM_HELD_PLACE_SQL, confirm_args)?;
        if updated.rows_affected == 0 {
            return Ok(false);
        }
        let _ = delete_recovery_sentinel(tx, args)?;
        Ok(true)
    })
}
