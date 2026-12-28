//! SQL statements and savepoint helpers backing [`super::typed_places`].

use crate::ports::{SqlQuery, SqlValue, StoragePort};

use super::RepoError;

/// The folders that show a document to the user, who agrees with no other one. The first
/// folder is never one that hides it. A link row can be stored under either id of the
/// document, and a hold only under the one of the server.
pub(super) const SHOWN_FOLDERS: &str = "SELECT k,l,l FROM w WHERE k='container-metadata' UNION SELECT w.k,w.l,p.container_id FROM w JOIN document_projection p ON p.local_id=w.l WHERE w.k<>'container-metadata' UNION SELECT w.k,w.l,x.container_id FROM w JOIN documents d ON d.app_kind=w.k AND d.local_id=w.l JOIN document_container_projection x ON x.document_id IN (d.local_id,d.document_id) WHERE w.k<>'container-metadata' AND NOT EXISTS(SELECT 1 FROM container_document_tombstone_holds h WHERE h.document_id=d.document_id AND h.container_id=x.container_id AND h.hidden=1 AND h.tombstoned_at<>'')";

pub(super) const SHOWN_PLACES_CTE: &str = "par(id,pid,m) AS (SELECT id,parent_id,0 FROM containers WHERE instr(id,'/')=0 AND (parent_id IS NULL OR instr(parent_id,'/')=0) UNION ALL SELECT id,parent_id,1 FROM container_signed_places WHERE instr(id,'/')=0 AND (parent_id IS NULL OR instr(parent_id,'/')=0)),a(k,l,o,i,p,d,m) AS (SELECT k,l,i,i,i||'/',1,0 FROM own WHERE i<>'' AND instr(i,'/')=0 UNION ALL SELECT a.k,a.l,a.o,n.pid,a.p||coalesce(n.pid,'')||'/',a.d+1,n.m FROM a JOIN par n ON n.id=a.i WHERE a.d<101 AND (n.pid IS NULL OR instr('/'||a.p,'/'||n.pid||'/')=0) AND (a.m=n.m OR (a.m=0 AND n.m=1 AND NOT EXISTS(SELECT 1 FROM containers c WHERE c.id=a.i)))) SELECT ";

pub(super) const SHOWN_PLACES_TAIL: &str = " FROM a WHERE a.i IS NULL OR (a.m=0 AND a.i<>a.o AND NOT EXISTS(SELECT 1 FROM par n WHERE n.id=a.i))";

/// Unsent work filtered by `?1`: empty string selects every row, otherwise only `local_id = ?1`.
pub(super) const UNSENT_BY_P1: &str = "SELECT k,l FROM (SELECT app_kind k,local_id l FROM document_history_updates WHERE update_id IS NOT NULL UNION ALL SELECT COALESCE((SELECT d.app_kind FROM documents d WHERE d.local_id=document_pending_attachments.local_id AND d.app_kind<>'container-metadata' LIMIT 1),'documents'),local_id FROM document_pending_attachments WHERE local_id<>'' UNION ALL SELECT COALESCE((SELECT d.app_kind FROM documents d WHERE d.app_kind<>'container-metadata' AND (d.local_id=local_intents.local_id OR d.document_id=local_intents.subject_id) LIMIT 1),'documents'),COALESCE(NULLIF(local_id,''),(SELECT d.local_id FROM documents d WHERE d.app_kind<>'container-metadata' AND d.document_id=local_intents.subject_id LIMIT 1)) FROM local_intents WHERE lane='document.placement' AND sync_status<>'synced' UNION ALL SELECT 'container-metadata',subject_id FROM local_intents WHERE lane IN ('container.create','container.move') AND sync_status<>'synced' UNION ALL SELECT app_kind,local_id FROM documents WHERE document_id IS NULL) WHERE l IS NOT NULL AND (?1='' OR l=?1)";

pub(super) const WAITS_SELECT_SQL: &str = "WITH RECURSIVE kept(p) AS (SELECT path FROM document_typed_places WHERE app_kind=?1 AND local_id=?2 AND path<>''),seg(p,id,rest) AS (SELECT p,'',p FROM kept UNION ALL SELECT p,substr(rest,1,instr(rest,'/')-1),substr(rest,instr(rest,'/')+1) FROM seg WHERE instr(rest,'/')>0),known(r) AS (SELECT r.value FROM seg f JOIN container_signed_places s ON s.id=f.id AND f.id<>'' AND instr('/'||f.p,'/'||s.id||'/'||coalesce(s.parent_id,'')||'/')>0 JOIN json_each(s.readers) r) SELECT ?1,?2,p.value->>0,'',p.value->>1 FROM json_each(?3) p WHERE NOT EXISTS(SELECT 1 FROM kept WHERE CASE WHEN substr(p,-2)='//' THEN p.value->>1=p ELSE instr(p.value->>1,p)=1 END) AND EXISTS(SELECT 1 FROM json_each(p.value->2) r WHERE r.value<>?4 AND r.value NOT IN (SELECT r FROM known))";

pub(super) const DEL_TYPED_PARTS: &[&str] = &[
    "DELETE FROM document_typed_places WHERE app_kind=?2 AND local_id=?1 AND NOT EXISTS(SELECT 1 FROM (",
    UNSENT_BY_P1,
    ") u WHERE u.k=?2)",
];

pub(super) const CHOOSE_FOLDERS_PARTS: &[&str] = &[
    "INSERT INTO document_typed_places(app_kind,local_id,container_id,path) WITH RECURSIVE w(k,l) AS (SELECT ?1,?2),s(k,l,i) AS (",
    SHOWN_FOLDERS,
    "),own(k,l,i) AS (SELECT ?1,?2,value FROM json_each(?3) EXCEPT SELECT * FROM s),",
    SHOWN_PLACES_CTE,
    "k,l,o,p",
    SHOWN_PLACES_TAIL,
    " ON CONFLICT(app_kind,local_id,container_id) DO UPDATE SET path=excluded.path,held_path=NULL",
];

pub(super) const CHOOSE_FOLDER_PLACE_PARTS: &[&str] = &[
    "UPDATE document_typed_places SET held_path=NULL,path=coalesce(substr(path,1,max(0,instr('/'||path,'/'||?1||'/')-1))||(WITH RECURSIVE own(k,l,i) AS (SELECT '','',?1),",
    SHOWN_PLACES_CTE,
    "p",
    SHOWN_PLACES_TAIL,
    "),'') WHERE instr('/'||path,'/'||?1||'/')>0 OR (app_kind='container-metadata' AND local_id=?1 AND container_id=?1)",
];

const NARROW_MATCH_SUBQUERY_HEAD: &str =
    " AND NOT EXISTS(SELECT 1 FROM (WITH RECURSIVE w(k,l) AS (SELECT ?1,?2),own(k,l,i) AS (";
const NARROW_MATCH_SUBQUERY_TAIL: &str =
    ") s WHERE s.o=container_id AND (s.p=path OR (substr(s.p,-2)<>'//' AND instr(path,s.p)=1)))";
const REFINE_OPEN_HEAD: &str = "UPDATE document_typed_places SET path=COALESCE((WITH RECURSIVE w(k,l) AS (SELECT ?1,?2),own(k,l,i) AS (";
const REFINE_OPEN_TAIL: &str = "a.p FROM a WHERE a.i IS NULL AND a.m=1 AND a.o=document_typed_places.container_id AND instr(a.p,document_typed_places.path)=1 AND a.p<>document_typed_places.path AND EXISTS(SELECT 1 FROM a b WHERE b.o=a.o AND b.p=document_typed_places.path AND b.m=0 AND NOT EXISTS(SELECT 1 FROM containers c WHERE c.id=b.i)) LIMIT 1),path) WHERE app_kind=?1 AND local_id=?2 AND path<>'' AND path<>'/' AND substr(path,-2)<>'//'";

pub(super) const CLEAR_HELD_PLACE_SQL: &str = "UPDATE document_typed_places SET held_path=NULL WHERE app_kind=?1 AND local_id=?2 AND held_path IS NOT NULL";
pub(super) const HAS_HELD_PLACE_SQL: &str = "SELECT 1 FROM document_typed_places t WHERE t.app_kind=?1 AND t.held_path IS NOT NULL AND (t.local_id=?2 OR (?2='' AND t.local_id IN (SELECT local_id FROM documents WHERE app_kind=?1 AND document_id=?3))) LIMIT 1";
pub(super) const CONFIRM_HELD_PLACE_SQL: &str = "UPDATE document_typed_places SET path=held_path,held_path=NULL WHERE app_kind=?1 AND local_id=?2 AND held_path=?3";

#[inline(never)]
pub(super) fn exec_parts<S: StoragePort + ?Sized>(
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

/// Inserts currently shown places for every `(k, l)` in `work_sql` that has no
/// rows in `document_typed_places` yet.
pub(super) fn insert_shown_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    work_sql: &str,
    bindings: &[SqlValue],
) -> Result<(), RepoError> {
    exec_with_shown_places(
        storage,
        &[
            "INSERT INTO document_typed_places(app_kind,local_id,container_id,path) WITH RECURSIVE w(k,l) AS (SELECT * FROM (",
            work_sql,
            ") EXCEPT SELECT app_kind,local_id FROM document_typed_places),own(k,l,i) AS (",
        ],
        &["k,l,o,p", SHOWN_PLACES_TAIL],
        bindings,
    )
}

fn exec_with_shown_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    head: &[&str],
    tail: &[&str],
    bindings: &[SqlValue],
) -> Result<(), RepoError> {
    let mut parts = Vec::with_capacity(head.len() + 3 + tail.len());
    parts.extend_from_slice(head);
    parts.extend_from_slice(&[SHOWN_FOLDERS, "),", SHOWN_PLACES_CTE]);
    parts.extend_from_slice(tail);
    exec_parts(storage, &parts, bindings.to_vec())
}

/// Narrows existing kept places for `(app_kind, local_id)` against the places
/// currently shown, first refining open prefixes whose unlisted ancestors are
/// now verified in `container_signed_places` (`a.m = 1` at the unlisted
/// boundary so unsigned `containers` rows cannot poison `known(r)`), then
/// dropping unmatched unheld rows and demoting unmatched held rows to
/// synthetic `path = ''` so open hold prompts stay intact.
pub(super) fn narrow_shown_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    bindings: &[SqlValue],
) -> Result<(), RepoError> {
    exec_with_shown_places(storage, &[REFINE_OPEN_HEAD], &[REFINE_OPEN_TAIL], bindings)?;
    for prefix in [
        "DELETE FROM document_typed_places WHERE app_kind=?1 AND local_id=?2 AND path<>'' AND path<>'/' AND held_path IS NULL",
        "UPDATE document_typed_places SET path='' WHERE app_kind=?1 AND local_id=?2 AND path<>'' AND path<>'/' AND held_path IS NOT NULL",
    ] {
        exec_with_shown_places(
            storage,
            &[prefix, NARROW_MATCH_SUBQUERY_HEAD],
            &["o,p", SHOWN_PLACES_TAIL, NARROW_MATCH_SUBQUERY_TAIL],
            bindings,
        )?;
    }
    Ok(())
}

/// Records the author-only Recovery sentinel `('', '/')` for any `(k, l)` in
/// `work_sql` that has no non-empty kept `path` row in `document_typed_places`.
pub(super) fn ensure_recovery_sentinel<S: StoragePort + ?Sized>(
    storage: &mut S,
    work_sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<(), RepoError> {
    exec_parts(
        storage,
        &[
            "INSERT OR IGNORE INTO document_typed_places(app_kind,local_id,container_id,path) SELECT DISTINCT k,l,'','/' FROM (",
            work_sql,
            ") WHERE NOT EXISTS(SELECT 1 FROM document_typed_places t WHERE t.app_kind=k AND t.local_id=l AND t.path<>'')",
        ],
        bindings,
    )
}

/// Removes any Recovery sentinel row `('', '/')` for `(app_kind, local_id)`,
/// returning whether one was deleted.
pub(super) fn delete_recovery_sentinel<S: StoragePort + ?Sized>(
    storage: &mut S,
    bindings: Vec<SqlValue>,
) -> Result<bool, RepoError> {
    let res = storage.exec(&SqlQuery {
        sql: "DELETE FROM document_typed_places WHERE app_kind=?1 AND local_id=?2 AND container_id='' AND path='/'"
            .to_owned(),
        bindings,
    })?;
    Ok(res.rows_affected > 0)
}
