import { useSuppressWindowToolbar } from "@tearleads/windowing";
import { TelemetryConsentSwitch } from "../../components/shared/TelemetryConsentSwitch";
import { IconPackSettings } from "./IconPackSettings";

export function GeneralSettings() {
  useSuppressWindowToolbar(true);

  return (
    <>
      <fieldset className="app-settings-group">
        <legend>Privacy</legend>
        <TelemetryConsentSwitch />
      </fieldset>
      <IconPackSettings />
    </>
  );
}
