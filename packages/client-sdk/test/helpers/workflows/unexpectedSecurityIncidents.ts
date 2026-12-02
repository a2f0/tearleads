import type { BackupSecurityIncidentRecorder } from "../../../src/data/backup/backupRestoreConflict";

/** Restore ledger stub for tests whose backups carry no equivocation evidence. */
export const unexpectedSecurityIncidents: BackupSecurityIncidentRecorder = {
  async record(error) {
    throw new Error("Unexpected security incident", { cause: error });
  },
};
