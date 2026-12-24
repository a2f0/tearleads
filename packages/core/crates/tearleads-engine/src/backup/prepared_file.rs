//! A backup file with more in it than this app writes, as an earlier version did, or
//! as anybody can prepare one.
#![allow(clippy::unwrap_used)]

use tearleads_client::backup::table::{BackupIndex, BackupTable};
use tearleads_client::ports::StoragePort;

use super::EngineBackupError;
use super::database::{
    RestoredDatabase, is_device_local_table_name, list_user_tables, read_backup_database,
    read_table_backup, restore_backup_database,
};

const NOW_MS: u64 = 1_781_518_830_000;
const NOW_ISO: &str = "2026-06-15T10:20:30.000Z";

pub(crate) struct PreparedFile {
    tables: Vec<BackupTable>,
    indexes: Vec<BackupIndex>,
}

impl PreparedFile {
    /// Everything in `storage`, with the tables that an export leaves out.
    pub(crate) fn of<S: StoragePort + ?Sized>(storage: &mut S) -> Self {
        let exported = read_backup_database(storage).unwrap();
        let mut tables = exported.tables;
        for table in list_user_tables(storage).unwrap() {
            if is_device_local_table_name(&table.name) {
                tables.push(read_table_backup(storage, &table).unwrap());
            }
        }
        Self {
            tables,
            indexes: exported.indexes,
        }
    }

    /// Changes the definition of `table`, which still has the same rows.
    pub(super) fn redefine(&mut self, table: &str, from: &str, to: &str) {
        let table = self.tables.iter_mut().find(|it| it.name == table).unwrap();
        assert_eq!(table.sql.matches(from).count(), 1, "{}", table.sql);
        table.sql = table.sql.replace(from, to);
    }

    pub(crate) fn restore_onto<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<(), EngineBackupError> {
        self.restore(storage).map(drop)
    }

    pub(crate) fn restore<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<RestoredDatabase, EngineBackupError> {
        self.restore_with_files(storage, &[])
    }

    /// `files` are the storage keys of the attachments in the file.
    pub(crate) fn restore_with_files<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        files: &[&str],
    ) -> Result<RestoredDatabase, EngineBackupError> {
        let (tables, indexes) = (&self.tables, &self.indexes);
        restore_backup_database(
            storage,
            tables,
            indexes,
            files,
            "peer-salt",
            NOW_MS,
            NOW_ISO,
        )
    }
}
