//! Unsent work out of a backup, and the places where it is shown.

use crate::ports::{SqlQuery, StoragePort};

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
