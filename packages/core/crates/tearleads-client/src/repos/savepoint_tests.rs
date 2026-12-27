//! Tests for SQLite savepoint error handling in [`super::run_in_savepoint`].

use super::*;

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
