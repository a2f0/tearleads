//! Unsent work goes along when the folder that it was written in is merged into another one.

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql};

/// Of a path that names the folder, only the part from there up is new.
const FOLLOW_FOLDER: &str = "UPDATE OR REPLACE document_typed_places SET container_id=iif(container_id=?1,?2,container_id),path=substr(path,1,instr('/'||path,'/'||?1||'/')-1)||?3,held_path=NULL WHERE instr('/'||path,'/'||?1||'/')>0";

/// What was written in the folder `from`, or below it, belongs to the folder `into` from now
/// on. `place` is the signed path of that one, from the folder up. The caller has made sure
/// that nobody but the user can read it there.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn follow_merged_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    from: &str,
    into: &str,
    place: &str,
) -> Result<(), RepoError> {
    let bindings = [from, into, place].map(|it| SqlValue::Text(it.to_owned()));
    let _ = exec_sql(storage, FOLLOW_FOLDER, bindings.to_vec())?;
    Ok(())
}
