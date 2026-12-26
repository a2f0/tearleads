import { useSuppressWindowToolbar } from "@tearleads/windowing";
import { useEffect, useId, useRef, useState } from "react";
import { MiniAppCheckbox } from "../../components/mini-app/MiniAppLayout";
import { networkModeOptions } from "../../components/shared/networkModeOptions";
import { useNetworkState } from "../../providers/api/useNetworkState";
import { useBackgroundSync } from "../../providers/host/useBackgroundSync";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import "./SettingsApp.css";

function backgroundSyncDescription(
  status: "disabled" | "enabled" | "blocked-by-pin",
  pinCodeEnabled: boolean,
): string {
  if (status === "blocked-by-pin") {
    return "Paused while PIN lock is enabled. Turn this off to keep background sync disabled after removing your PIN, or remove your PIN in Security to resume.";
  }
  if (pinCodeEnabled) {
    return "Unavailable while PIN lock is enabled. Remove your PIN in Security to allow background sync.";
  }
  return "Off by default. Lets this device finish queued changes and fetch updates while the app is closed.";
}

function toggleErrorText(error: unknown): string {
  const message = unknownErrorMessage(error).trim();
  return message.length > 0
    ? message
    : "Could not update background sync setting.";
}

export function NetworkSettings() {
  useSuppressWindowToolbar(true);
  const name = useId();
  const backgroundSyncSwitchId = useId();
  const backgroundSyncNoteId = useId();
  const [toggleError, setToggleError] = useState<string | null>(null);
  const toggleRequestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const { mode, setNetworkMode } = useNetworkState();
  const backgroundSync = useBackgroundSync();
  const backgroundSyncChecked = backgroundSync.state.userEnabled;
  // While PIN lock is active, prevent turning background sync ON, but let a
  // user in `blocked-by-pin` withdraw their opt-in so removing the PIN later
  // does not silently resume sealing credentials.
  const backgroundSyncDisabled =
    backgroundSync.pinCodeEnabled && !backgroundSync.state.userEnabled;

  const handleBackgroundSyncToggle = async (nextEnabled: boolean) => {
    if (backgroundSync.pinCodeEnabled && nextEnabled) return;
    const seq = ++toggleRequestSeqRef.current;
    setToggleError(null);
    const isLatest = () =>
      mountedRef.current && toggleRequestSeqRef.current === seq;
    try {
      await backgroundSync.setEnabled(nextEnabled);
      if (isLatest()) setToggleError(null);
    } catch (error: unknown) {
      if (isLatest()) setToggleError(toggleErrorText(error));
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
            className="app-settings-toggle"
            htmlFor={backgroundSyncSwitchId}
          >
            <MiniAppCheckbox
              aria-checked={backgroundSyncChecked}
              aria-describedby={backgroundSyncNoteId}
              checked={backgroundSyncChecked}
              disabled={backgroundSyncDisabled}
              id={backgroundSyncSwitchId}
              onChange={(event) => {
                void handleBackgroundSyncToggle(event.currentTarget.checked);
              }}
              role="switch"
            />
            Sync in background
          </label>
          <p className="app-settings-hint" id={backgroundSyncNoteId}>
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
