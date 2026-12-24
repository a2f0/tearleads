//! Unsent work out of a backup, and the places where it is shown.

use tearleads_core::canonical::StringMap;

use crate::ports::{SqlQuery, SqlValue, StoragePort};

use super::RepoError;
use super::typed_places::{SHOWN_FOLDERS, SHOWN_PLACES_CTE, SHOWN_PLACES_TAIL};

/// A place that ends at a folder without a row here is known only up to that folder.
const HOLD_WORK_SHOWN_ELSEWHERE: &[&str] = &[
    "UPDATE document_typed_places SET path='/',held_path=NULL WHERE path<>'' AND NOT EXISTS(SELECT 1 FROM (WITH RECURSIVE w(k,l) AS (SELECT DISTINCT app_kind,local_id FROM document_typed_places),own(k,l,i) AS (",
    SHOWN_FOLDERS,
    "),",
    SHOWN_PLACES_CTE,
    "k,l,o,p",
    SHOWN_PLACES_TAIL,
    ") s WHERE s.k=app_kind AND s.l=local_id AND s.o=container_id AND (s.p=path OR (substr(s.p,-2)<>'//' AND instr(path,s.p)=1)))",
];

/// The ID of a note on the server. A note that has none is created in the places where it is
/// shown, and with the ID that it had before if there was one. So it comes with those.
const NOTES_WITH_FILES: &[&str] = &[
    "WITH RECURSIVE f(l) AS (SELECT local_id FROM document_pending_attachments UNION SELECT local_id FROM document_attachment_blob_projection),w(k,l) AS (SELECT app_kind,local_id FROM documents WHERE app_kind<>'container-metadata' AND document_id IS NULL AND local_id IN f),own(k,l,i) AS (",
    SHOWN_FOLDERS,
    "),",
    SHOWN_PLACES_CTE,
    "a.l AS l,a.k||' '||a.p AS x",
    SHOWN_PLACES_TAIL,
    " UNION SELECT local_id,app_kind||' '||COALESCE(document_id,' '||COALESCE(recovery_document_id,'')) FROM documents WHERE app_kind<>'container-metadata' AND local_id IN f ORDER BY 1,2",
];

/// Tells which note each local ID with a file stands for. A backup can use the same local ID
/// for another note.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn read_notes_with_files<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringMap<String>, RepoError> {
    let found = storage.exec(&SqlQuery {
        sql: NOTES_WITH_FILES.concat(),
        bindings: Vec::new(),
    })?;
    let mut notes = StringMap::<String>::new();
    for row in found.rows {
        let (Some(SqlValue::Text(local_id)), Some(SqlValue::Text(part))) =
            (row.columns.get("l"), row.columns.get("x"))
        else {
            continue;
        };
        if let Some(note) = notes.get_mut(local_id) {
            note.push('\n');
            note.push_str(part);
        } else {
            let _ = notes.insert(local_id.clone(), part.clone());
        }
    }
    Ok(notes)
}

/// Has unsent work wait for the user that a backup shows in another place than the one it
/// names for it. A place that names nobody lets the work go only to the user alone.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn hold_work_shown_elsewhere<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), RepoError> {
    let _ = storage.exec(&SqlQuery {
        sql: HOLD_WORK_SHOWN_ELSEWHERE.concat(),
        bindings: Vec::new(),
    })?;
    Ok(())
}
