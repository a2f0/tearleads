//! Where unsent work was written, and whether it may go to where the folder is signed.
//!
//! Nothing signs a folder listing, so the server can show a folder in another place than its
//! signed one. What a user writes belongs to the place that the device showed then. It goes to
//! another place only if nobody can read it there who could not read it in the old one.
//!
//! People and groups count as the signed heads name them, on every folder of a path. A group
//! that the old path does not name is somebody new: its members are not looked up. A folder of
//! the old path whose head was never verified here names nobody, so in doubt the work waits.

use crate::ports::{SqlQuery, SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text_bind, run_in_savepoint};

const DOCUMENTS: &str = "documents";

const SHOWN_FOLDERS: &str = "SELECT k,l,l FROM w WHERE k='container-metadata' UNION SELECT w.k,w.l,p.container_id FROM w JOIN document_projection p ON p.local_id=w.l WHERE w.k<>'container-metadata' UNION SELECT w.k,w.l,x.container_id FROM w JOIN documents d ON d.app_kind=w.k AND d.local_id=w.l JOIN document_container_projection x ON x.document_id IN (d.local_id,d.document_id) WHERE w.k<>'container-metadata'";

const SHOWN_PLACES_CTE: &str = "par(id,pid,m) AS (SELECT id,parent_id,0 FROM containers WHERE instr(id,'/')=0 AND (parent_id IS NULL OR instr(parent_id,'/')=0) UNION ALL SELECT id,parent_id,1 FROM container_signed_places WHERE instr(id,'/')=0 AND (parent_id IS NULL OR instr(parent_id,'/')=0)),a(k,l,o,i,p,d,m) AS (SELECT k,l,i,i,i||'/',1,0 FROM own WHERE i<>'' AND instr(i,'/')=0 UNION ALL SELECT a.k,a.l,a.o,n.pid,a.p||coalesce(n.pid,'')||'/',a.d+1,n.m FROM a JOIN par n ON n.id=a.i WHERE a.d<101 AND (n.pid IS NULL OR instr('/'||a.p,'/'||n.pid||'/')=0) AND (a.m=n.m OR (a.m=0 AND n.m=1 AND NOT EXISTS(SELECT 1 FROM containers c WHERE c.id=a.i)))) SELECT ";

const SHOWN_PLACES_TAIL: &str = " FROM a WHERE a.i IS NULL OR (a.m=0 AND a.i<>a.o AND NOT EXISTS(SELECT 1 FROM par n WHERE n.id=a.i))";

/// Unsent work filtered by `?1`: empty string selects every row, otherwise only `local_id = ?1`.
const UNSENT_BY_P1: &str = "SELECT k,l FROM (SELECT app_kind k,local_id l FROM document_history_updates WHERE update_id IS NOT NULL UNION ALL SELECT COALESCE((SELECT d.app_kind FROM documents d WHERE d.local_id=document_pending_attachments.local_id AND d.app_kind<>'container-metadata' LIMIT 1),'documents'),local_id FROM document_pending_attachments WHERE local_id<>'' UNION ALL SELECT COALESCE((SELECT d.app_kind FROM documents d WHERE d.app_kind<>'container-metadata' AND (d.local_id=local_intents.local_id OR d.document_id=local_intents.subject_id) LIMIT 1),'documents'),COALESCE(NULLIF(local_id,''),(SELECT d.local_id FROM documents d WHERE d.app_kind<>'container-metadata' AND d.document_id=local_intents.subject_id LIMIT 1)) FROM local_intents WHERE lane='document.placement' AND sync_status<>'synced' UNION ALL SELECT 'container-metadata',subject_id FROM local_intents WHERE lane IN ('container.create','container.move') AND sync_status<>'synced' UNION ALL SELECT app_kind,local_id FROM documents WHERE document_id IS NULL) WHERE l IS NOT NULL AND (?1='' OR l=?1)";

const WAITS_SELECT_SQL: &str = "WITH RECURSIVE kept(p) AS (SELECT path FROM document_typed_places WHERE app_kind=?1 AND local_id=?2 AND path<>''),seg(p,id,rest) AS (SELECT p,'',p FROM kept UNION ALL SELECT p,substr(rest,1,instr(rest,'/')-1),substr(rest,instr(rest,'/')+1) FROM seg WHERE instr(rest,'/')>0),known(r) AS (SELECT r.value FROM seg f JOIN container_signed_places s ON s.id=f.id AND f.id<>'' AND instr('/'||f.p,'/'||s.id||'/'||coalesce(s.parent_id,'')||'/')>0 JOIN json_each(s.readers) r) SELECT ?1,?2,p.value->>0,'',p.value->>1 FROM json_each(?3) p WHERE NOT EXISTS(SELECT 1 FROM kept WHERE CASE WHEN substr(p,-2)='//' THEN p.value->>1=p ELSE instr(p.value->>1,p)=1 END) AND EXISTS(SELECT 1 FROM json_each(p.value->2) r WHERE r.value<>?4 AND r.value NOT IN (SELECT r FROM known))";

const DEL_TYPED_PARTS: &[&str] = &[
    "DELETE FROM document_typed_places WHERE app_kind=?2 AND local_id=?1 AND NOT EXISTS(SELECT 1 FROM (",
    UNSENT_BY_P1,
    ") u WHERE u.k=?2)",
];

const CHOOSE_FOLDERS_PARTS: &[&str] = &[
    "INSERT INTO document_typed_places(app_kind,local_id,container_id,path) WITH RECURSIVE w(k,l) AS (SELECT ?1,?2),s(k,l,i) AS (",
    SHOWN_FOLDERS,
    "),own(k,l,i) AS (SELECT ?1,?2,value FROM json_each(?3) EXCEPT SELECT * FROM s),",
    SHOWN_PLACES_CTE,
    "k,l,o,p",
    SHOWN_PLACES_TAIL,
    " ON CONFLICT(app_kind,local_id,container_id) DO UPDATE SET path=excluded.path,held_path=NULL",
];

const CHOOSE_FOLDER_PLACE_PARTS: &[&str] = &[
    "UPDATE document_typed_places SET held_path=NULL,path=coalesce(substr(path,1,max(0,instr('/'||path,'/'||?1||'/')-1))||(WITH RECURSIVE own(k,l,i) AS (SELECT '','',?1),",
    SHOWN_PLACES_CTE,
    "p",
    SHOWN_PLACES_TAIL,
    "),'') WHERE instr('/'||path,'/'||?1||'/')>0 OR (app_kind='container-metadata' AND local_id=?1 AND container_id=?1)",
];

#[inline(never)]
fn exec_parts<S: StoragePort + ?Sized>(
    storage: &mut S,
    parts: &[&str],
    bindings: Vec<SqlValue>,
) -> Result<(), RepoError> {
    let mut sql = String::new();
    for part in parts {
        sql.push_str(part);
    }
    let _ = storage.exec(&SqlQuery { sql, bindings })?;
    Ok(())
}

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

fn keep_shown_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    work_sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<(), RepoError> {
    exec_parts(
        storage,
        &[
            "INSERT INTO document_typed_places(app_kind,local_id,container_id,path) WITH RECURSIVE w(k,l) AS (SELECT * FROM (",
            work_sql,
            ") EXCEPT SELECT app_kind,local_id FROM document_typed_places),own(k,l,i) AS (",
            SHOWN_FOLDERS,
            "),",
            SHOWN_PLACES_CTE,
            "k,l,o,p",
            SHOWN_PLACES_TAIL,
        ],
        bindings,
    )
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

fn encode_json_string_array(values: &[&str]) -> String {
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
/// JSON array of `<subject type>:<subject id>`.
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
        "INSERT INTO container_signed_places(id,parent_id,readers) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,readers=excluded.readers WHERE parent_id IS NOT excluded.parent_id OR readers<>excluded.readers",
        vec![
            SqlValue::Text(container_id.to_owned()),
            opt_text_bind(parent_id),
            SqlValue::Text(readers.to_owned()),
        ],
    )?;
    Ok(())
}

/// The parent of a folder in its newest signed head that this device has verified. The outer
/// `None` means that it has verified none, and the inner one that the folder is a root.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_signed_parent<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<Option<String>>, RepoError> {
    let res = exec_sql(
        storage,
        "SELECT parent_id FROM container_signed_places WHERE id=?1",
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    let parent = |row| super::opt_text(row, "container_signed_places", "parent_id");
    res.rows.first().map(parent).transpose()
}

/// Keeps the place of a document whose next work is about to be stored.
///
/// The first place counts for as long as anything waits: typing on does not say that the user
/// agrees with another one.
///
/// # Errors
/// Returns [`RepoError::Storage`].
#[inline(never)]
pub fn keep_typed_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "keep_typed_places", |tx| {
        exec_parts(tx, DEL_TYPED_PARTS, document(local_id, app_kind))?;
        keep_shown_places(tx, "SELECT ?1,?2", document(app_kind, local_id))
    })
}

fn keep_unsent_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    keep_shown_places(
        storage,
        UNSENT_BY_P1,
        vec![SqlValue::Text(local_id.to_owned())],
    )
}

/// Keeps the place of a new note, whose work is stored before its folder is.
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
/// where they see those that are new. The other folders keep the place that they had.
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
        let mut bindings = document(&app_kind, local_id);
        bindings.push(SqlValue::Text(encode_json_string_array(linked)));
        exec_parts(tx, CHOOSE_FOLDERS_PARTS, bindings.clone())?;
        let _ = exec_sql(
            tx,
            "DELETE FROM document_typed_places WHERE app_kind=?1 AND local_id=?2 AND container_id NOT IN (SELECT value FROM json_each(?3))",
            bindings,
        )?;
        Ok(())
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
    exec_parts(
        storage,
        CHOOSE_FOLDER_PLACE_PARTS,
        vec![SqlValue::Text(container_id.to_owned())],
    )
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

const CLEAR_HELD_PLACE_SQL: &str = "UPDATE document_typed_places SET held_path=NULL WHERE app_kind=?1 AND local_id=?2 AND held_path IS NOT NULL";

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

const HAS_HELD_PLACE_SQL: &str = "SELECT 1 FROM document_typed_places t WHERE t.app_kind=?1 AND t.held_path IS NOT NULL AND (t.local_id=?2 OR (?2='' AND t.local_id IN (SELECT local_id FROM documents WHERE app_kind=?1 AND document_id=?3))) LIMIT 1";
const CONFIRM_HELD_PLACE_SQL: &str = "UPDATE document_typed_places SET path=held_path,held_path=NULL WHERE app_kind=?1 AND local_id=?2 AND held_path=?3";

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
    let updated = exec_sql(
        storage,
        CONFIRM_HELD_PLACE_SQL,
        with_arg(document(app_kind, local_id), held_path),
    )?;
    Ok(updated.rows_affected > 0)
}
