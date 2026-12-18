//! One read transaction around a read command's statements, for hosts whose
//! SQLite locks its file around every statement outside a transaction.

use tearleads_client::ports::{PortError, SqlQuery, StoragePort as _};

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

fn exec_plain<H: EngineHostCallbacks>(host: &H, sql: &str) -> Result<(), PortError> {
    HostStoragePort::new(host)
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .map(|_| ())
}

/// Holds a read command's statements in one SQLite transaction until dropped.
///
/// Outside a transaction every statement is its own: SQLite takes the file
/// lock, checks whether another connection changed the file, runs the
/// statement, and drops the lock. A command that reads with several
/// statements pays that for each one. Inside `BEGIN ... COMMIT` it pays once,
/// and all its statements read one snapshot.
///
/// Only for commands that do not write and never begin a transaction of
/// their own. It does nothing when the host does not ask for it
/// ([`EngineHostCallbacks::locks_per_statement`]) or when `BEGIN` fails, as
/// it does inside a transaction that is already open: the command then runs
/// as it would have, and the outer transaction is left alone.
///
/// It ends with `COMMIT`, not `ROLLBACK`: outside a transaction each
/// statement of a command takes effect as it runs, so committing keeps what a
/// command did exactly as it was, whatever the command.
#[must_use = "the transaction ends when this is dropped; bind it for the command's reads"]
pub(crate) struct ReadTransaction<'a, H: EngineHostCallbacks> {
    host: &'a H,
    open: bool,
}

impl<'a, H: EngineHostCallbacks> ReadTransaction<'a, H> {
    /// Begins the transaction, if the host wants one and none is open.
    pub(crate) fn begin(host: &'a H) -> Self {
        let open = host.locks_per_statement() && exec_plain(host, "BEGIN").is_ok();
        Self { host, open }
    }
}

impl<H: EngineHostCallbacks> Drop for ReadTransaction<'_, H> {
    /// Ends the transaction on every path out of the command, so that no
    /// later write lands in a transaction nobody commits.
    fn drop(&mut self) {
        if self.open && exec_plain(self.host, "COMMIT").is_err() {
            let _ = exec_plain(self.host, "ROLLBACK");
        }
    }
}
