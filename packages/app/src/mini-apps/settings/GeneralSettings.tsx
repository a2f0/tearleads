import { useSuppressWindowToolbar } from "@tearleads/windowing";
import { TelemetryConsentSwitch } from "../../components/shared/TelemetryConsentSwitch";
import { IconPackSettings } from "./IconPackSettings";
import { StartScreenSettings } from "./StartScreenSettings";

export function GeneralSettings() {
  useSuppressWindowToolbar(true);

  return (
    <>
      <fieldset className="app-settings-group">
        <legend>Privacy</legend>
        <TelemetryConsentSwitch />
      </fieldset>
      <StartScreenSettings />
      <IconPackSettings />
    </>
  );
}
