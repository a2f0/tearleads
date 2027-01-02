//! Tests for SQLite savepoint error handling in [`super::run_in_savepoint`].

use super::*;
use crate::ports::SqlQueryResult;

struct ScriptedSavepointStorage {
    sqls: Vec<String>,
    fail_release_count: usize,
    fail_rollback: bool,
}

impl StoragePort for ScriptedSavepointStorage {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.sqls.push(query.sql.clone());
        if self.fail_rollback && query.sql.starts_with("ROLLBACK TO SAVEPOINT") {
            return Err(PortError::Unavailable("disk full".to_owned()));
        }
        if query.sql.starts_with("RELEASE SAVEPOINT") && self.fail_release_count > 0 {
            self.fail_release_count -= 1;
            return Err(PortError::Unavailable("busy on release".to_owned()));
        }
        Ok(SqlQueryResult::default())
    }
}

#[test]
fn run_in_savepoint_surfaces_rollback_failure() {
    let mut storage = ScriptedSavepointStorage {
        sqls: Vec::new(),
        fail_release_count: 0,
        fail_rollback: true,
    };
    let result: Result<(), RepoError> = run_in_savepoint(&mut storage, "test_sp", |_| {
        Err(RepoError::InvalidInput("boom".to_owned()))
    });
    assert!(matches!(
        result,
        Err(RepoError::SavepointRollbackFailed(err))
            if err.inner.contains("boom")
                && matches!(&err.rollback, PortError::Unavailable(msg) if msg == "disk full")
    ));
}

#[test]
fn run_in_savepoint_handles_release_failure_and_nested_rollback() {
    // Case 1: RELEASE fails, recovery ROLLBACK+RELEASE succeeds -> returns release Storage error.
    let mut s1 = ScriptedSavepointStorage {
        sqls: Vec::new(),
        fail_release_count: 1,
        fail_rollback: false,
    };
    let r1: Result<(), RepoError> = run_in_savepoint(&mut s1, "rel_sp", |_| Ok(()));
    assert!(matches!(
        r1,
        Err(RepoError::Storage(PortError::Unavailable(msg))) if msg == "busy on release"
    ));
    assert_eq!(
        s1.sqls,
        vec![
            "SAVEPOINT rel_sp",
            "RELEASE SAVEPOINT rel_sp",
            "ROLLBACK TO SAVEPOINT rel_sp",
            "RELEASE SAVEPOINT rel_sp",
        ]
    );

    // Case 2: RELEASE fails AND recovery ROLLBACK fails -> surfaces SavepointRollbackFailed.
    let mut s2 = ScriptedSavepointStorage {
        sqls: Vec::new(),
        fail_release_count: 1,
        fail_rollback: true,
    };
    let r2: Result<(), RepoError> = run_in_savepoint(&mut s2, "rel_sp", |_| Ok(()));
    assert!(matches!(
        r2,
        Err(RepoError::SavepointRollbackFailed(err))
            if err.inner.contains("busy on release")
                && matches!(&err.rollback, PortError::Unavailable(msg) if msg == "disk full")
    ));
}

#[derive(Debug)]
enum CallerError {
    Repo(RepoError),
    Refused,
}

impl std::fmt::Display for CallerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl From<RepoError> for CallerError {
    fn from(err: RepoError) -> Self {
        Self::Repo(err)
    }
}

impl SavepointError for CallerError {
    fn is_storage_full(&self) -> bool {
        matches!(self, Self::Repo(err) if err.is_storage_full())
    }
}

#[test]
fn try_in_savepoint_undoes_the_writes_and_keeps_the_error_of_the_caller() {
    let mut storage = ScriptedSavepointStorage {
        sqls: Vec::new(),
        fail_release_count: 0,
        fail_rollback: false,
    };
    let refused: Result<(), _> =
        try_in_savepoint(&mut storage, "own_sp", |_| Err(CallerError::Refused));
    assert!(matches!(refused, Err(CallerError::Refused)));
    assert_eq!(
        storage.sqls,
        [
            "SAVEPOINT own_sp",
            "ROLLBACK TO SAVEPOINT own_sp",
            "RELEASE SAVEPOINT own_sp",
        ]
    );
}

#[test]
fn try_in_savepoint_tells_the_caller_that_its_writes_are_still_there() {
    let mut storage = ScriptedSavepointStorage {
        sqls: Vec::new(),
        fail_release_count: 0,
        fail_rollback: true,
    };
    let refused: Result<(), _> =
        try_in_savepoint(&mut storage, "own_sp", |_| Err(CallerError::Refused));
    assert!(matches!(
        refused,
        Err(CallerError::Repo(RepoError::SavepointRollbackFailed(err)))
            if err.inner.contains("Refused")
    ));
}

#[test]
fn try_in_savepoint_undoes_the_writes_if_they_cannot_be_released() {
    let mut storage = ScriptedSavepointStorage {
        sqls: Vec::new(),
        fail_release_count: 1,
        fail_rollback: false,
    };
    let done: Result<(), CallerError> = try_in_savepoint(&mut storage, "own_sp", |_| Ok(()));
    assert!(
        matches!(done, Err(CallerError::Repo(err)) if err.to_string().contains("busy on release"))
    );
    assert_eq!(
        storage.sqls,
        [
            "SAVEPOINT own_sp",
            "RELEASE SAVEPOINT own_sp",
            "ROLLBACK TO SAVEPOINT own_sp",
            "RELEASE SAVEPOINT own_sp",
        ]
    );
}

struct AutoAbortedSavepointStorage {
    fail_release_with: Option<PortError>,
    rollback_error: PortError,
}

impl StoragePort for AutoAbortedSavepointStorage {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.starts_with("ROLLBACK TO SAVEPOINT") {
            return Err(self.rollback_error.clone());
        }
        if query.sql.starts_with("RELEASE SAVEPOINT")
            && let Some(err) = self.fail_release_with.take()
        {
            return Err(err);
        }
        Ok(SqlQueryResult::default())
    }
}

#[test]
fn run_in_savepoint_preserves_storage_full_when_sqlite_auto_aborted_savepoint() {
    let no_such_sp = PortError::Io("SQLITE_ERROR: no such savepoint: sp".to_owned());

    // Abort path: inner StorageFull + auto-aborted savepoint preserves StorageFull.
    let mut abort_storage = AutoAbortedSavepointStorage {
        fail_release_with: None,
        rollback_error: no_such_sp.clone(),
    };
    let abort_err = run_in_savepoint(&mut abort_storage, "sp", |_| -> Result<(), RepoError> {
        Err(RepoError::Storage(PortError::StorageFull(
            "SQLITE_FULL: database or disk is full".to_owned(),
        )))
    })
    .unwrap_err();
    assert!(matches!(
        abort_err,
        RepoError::Storage(PortError::StorageFull(_))
    ));

    // Release path: RELEASE StorageFull + auto-aborted savepoint preserves StorageFull.
    let mut release_storage = AutoAbortedSavepointStorage {
        fail_release_with: Some(PortError::StorageFull(
            "SQLITE_FULL: database or disk is full".to_owned(),
        )),
        rollback_error: no_such_sp.clone(),
    };
    let release_err = run_in_savepoint(&mut release_storage, "sp", |_| Ok(())).unwrap_err();
    assert!(matches!(
        release_err,
        RepoError::Storage(PortError::StorageFull(_))
    ));

    // Non-storage-full error with "no such savepoint" still surfaces SavepointRollbackFailed.
    let mut non_full_storage = AutoAbortedSavepointStorage {
        fail_release_with: None,
        rollback_error: no_such_sp,
    };
    let non_full_err =
        run_in_savepoint(&mut non_full_storage, "sp", |_| -> Result<(), RepoError> {
            Err(RepoError::InvalidInput("constraint".to_owned()))
        })
        .unwrap_err();
    assert!(matches!(
        non_full_err,
        RepoError::SavepointRollbackFailed(_)
    ));
}
