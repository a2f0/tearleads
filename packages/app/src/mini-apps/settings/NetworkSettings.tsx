import { useSuppressWindowToolbar } from "@tearleads/windowing";
import { useId, useState } from "react";
import { MiniAppCheckbox } from "../../components/mini-app/MiniAppLayout";
import { networkModeOptions } from "../../components/shared/networkModeOptions";
import { useNetworkState } from "../../providers/api/useNetworkState";
import { useBackgroundSync } from "../../providers/host/useBackgroundSync";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";

function backgroundSyncDescription(
  status: "disabled" | "enabled" | "blocked-by-pin",
  pinCodeEnabled: boolean,
): string {
  if (status === "blocked-by-pin") {
    return "Paused while PIN lock is enabled. Remove your PIN in Security to resume background sync.";
  }
  if (pinCodeEnabled) {
    return "Unavailable while PIN lock is enabled. Remove your PIN in Security to allow background sync.";
  }
  return "Off by default. Lets this device finish queued changes and fetch updates while the app is closed.";
}

export function NetworkSettings() {
  useSuppressWindowToolbar(true);
  const name = useId();
  const backgroundSyncSwitchId = useId();
  const backgroundSyncNoteId = useId();
  const [toggleError, setToggleError] = useState<string | null>(null);
  const { mode, setNetworkMode } = useNetworkState();
  const backgroundSync = useBackgroundSync();
  const backgroundSyncChecked = backgroundSync.state.status === "enabled";

  const handleBackgroundSyncToggle = async (nextEnabled: boolean) => {
    setToggleError(null);
    try {
      await backgroundSync.setEnabled(nextEnabled);
    } catch (error: unknown) {
      const message = unknownErrorMessage(error).trim();
      setToggleError(
        message.length > 0
          ? message
          : "Could not update background sync setting.",
      );
    }
  };

  return (
    <>
      <fieldset className="app-settings-choices">
        <legend>Network control</legend>
        {networkModeOptions.map((option) => (
          <label key={option.mode}>
            <input
              checked={option.mode === mode}
              name={name}
              onChange={() => setNetworkMode(option.mode)}
              type="radio"
              value={option.mode}
            />
            {option.label}
          </label>
        ))}
      </fieldset>
      {backgroundSync.available && (
        <fieldset className="app-settings-group">
          <legend>Background sync</legend>
          <label
            className="app-settings-switch"
            htmlFor={backgroundSyncSwitchId}
          >
            <MiniAppCheckbox
              aria-checked={backgroundSyncChecked}
              aria-describedby={backgroundSyncNoteId}
              checked={backgroundSyncChecked}
              disabled={backgroundSync.pinCodeEnabled}
              id={backgroundSyncSwitchId}
              onChange={(event) => {
                void handleBackgroundSyncToggle(event.currentTarget.checked);
              }}
              role="switch"
            />
            Sync in background
          </label>
          <p className="app-settings-note" id={backgroundSyncNoteId}>
            {backgroundSyncDescription(
              backgroundSync.state.status,
              backgroundSync.pinCodeEnabled,
            )}
          </p>
          {toggleError && (
            <p className="app-settings-error" role="alert">
              {toggleError}
            </p>
          )}
        </fieldset>
      )}
    </>
  );
}
