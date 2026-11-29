import { AppWindow } from "../shared/gates/AppWindow";
import { LocalKeyringUnlockGate } from "../shared/gates/LocalKeyringUnlockGate";
import { Root } from "./Root";

export function RootApp() {
  return (
    <LocalKeyringUnlockGate appName="Root">
      <AppWindow>
        <Root />
      </AppWindow>
    </LocalKeyringUnlockGate>
  );
}
