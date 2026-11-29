import { AppWindow } from "../shared/gates/AppWindow";
import { LocalKeyringUnlockGate } from "../shared/gates/LocalKeyringUnlockGate";
import { BackupRestore } from "./BackupRestore";

export function BackupRestoreApp() {
  return (
    <LocalKeyringUnlockGate appName="Backup / Restore">
      <AppWindow>
        <BackupRestore />
      </AppWindow>
    </LocalKeyringUnlockGate>
  );
}
