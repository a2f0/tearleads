import {
  NavigationModeChoices,
  useSuppressWindowToolbar,
} from "@tearleads/windowing";
import { TelemetryConsentSwitch } from "../../components/shared/TelemetryConsentSwitch";
import { useLayoutChoice } from "../../navigation/useLayoutChoice";
import { AccountSettings } from "./AccountSettings";
import { IconPackSettings } from "./IconPackSettings";
import { LegalSupportSettings } from "./LegalSupportSettings";
import { StartScreenSettings } from "./StartScreenSettings";
import { ThumbnailSettings } from "./ThumbnailSettings";

export function GeneralSettings() {
  useSuppressWindowToolbar(true);
  const layout = useLayoutChoice();

  return (
    <>
      <fieldset className="app-settings-group">
        <legend>Privacy</legend>
        <TelemetryConsentSwitch />
      </fieldset>
      <ThumbnailSettings />
      {layout && (
        <NavigationModeChoices {...layout} className="app-settings-choices" />
      )}
      <StartScreenSettings />
      <IconPackSettings />
      <AccountSettings />
      <LegalSupportSettings />
    </>
  );
}
