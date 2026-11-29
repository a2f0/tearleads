import { AppWindow } from "../shared/gates/AppWindow";
import { LocalKeyringUnlockGate } from "../shared/gates/LocalKeyringUnlockGate";
import { SHARED_WITH_ME_LABELS } from "./labels";
import { SharedWithMe } from "./SharedWithMe";

export function SharedWithMeApp() {
  return (
    <LocalKeyringUnlockGate appName={SHARED_WITH_ME_LABELS.title}>
      <AppWindow>
        <SharedWithMe />
      </AppWindow>
    </LocalKeyringUnlockGate>
  );
}
