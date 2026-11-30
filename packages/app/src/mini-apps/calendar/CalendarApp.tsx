import { AppWindow } from "../shared/gates/AppWindow";
import { LocalKeyringUnlockGate } from "../shared/gates/LocalKeyringUnlockGate";
import { Calendar } from "./Calendar";
import { CALENDAR_LABELS } from "./labels";

export function CalendarApp() {
  return (
    <LocalKeyringUnlockGate appName={CALENDAR_LABELS.title}>
      <AppWindow>
        <Calendar />
      </AppWindow>
    </LocalKeyringUnlockGate>
  );
}
