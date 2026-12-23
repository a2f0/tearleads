//! A backup file with more in it than this app writes, as an earlier version did, or
//! as anybody can prepare one.
#![allow(clippy::unwrap_used)]

use tearleads_client::backup::table::{BackupIndex, BackupTable};
use tearleads_client::ports::StoragePort;

use super::EngineBackupError;
use super::database::{
    is_device_local_table_name, list_user_tables, read_backup_database, read_table_backup,
    restore_backup_database,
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

    pub(crate) fn restore_onto<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<(), EngineBackupError> {
        let salt = "peer-salt";
        restore_backup_database(storage, &self.tables, &self.indexes, salt, NOW_MS, NOW_ISO)
            .map(drop)
    }
}
