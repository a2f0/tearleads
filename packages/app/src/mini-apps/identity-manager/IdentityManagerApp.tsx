import { AppWindow } from "../shared/gates/AppWindow";
import { LocalKeyringUnlockGate } from "../shared/gates/LocalKeyringUnlockGate";
import { IdentityManager } from "./IdentityManager";

export function IdentityManagerApp() {
  return (
    <LocalKeyringUnlockGate
      appName="Identity Manager"
      requireLocalIdentity={false}
    >
      <AppWindow>
        <IdentityManager />
      </AppWindow>
    </LocalKeyringUnlockGate>
  );
}
