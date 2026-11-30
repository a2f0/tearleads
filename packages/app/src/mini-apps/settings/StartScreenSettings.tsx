import { useId } from "react";
import {
  START_SCREEN_APP_IDS,
  useStartScreen,
} from "../../navigation/StartScreenProvider";
import { MINI_APP_TITLES } from "../catalog";

/**
 * Picks the mini-app the launcher starts on: the routed shell's home and the
 * window an empty desktop opens.
 */
export function StartScreenSettings() {
  const name = useId();
  const { setStartAppId, startAppId } = useStartScreen();

  return (
    <fieldset className="app-settings-choices">
      <legend>Start screen</legend>
      {START_SCREEN_APP_IDS.map((appId) => (
        <label key={appId}>
          <input
            checked={appId === startAppId}
            name={name}
            onChange={() => setStartAppId(appId)}
            type="radio"
            value={appId}
          />
          {MINI_APP_TITLES[appId]}
        </label>
      ))}
    </fieldset>
  );
}
