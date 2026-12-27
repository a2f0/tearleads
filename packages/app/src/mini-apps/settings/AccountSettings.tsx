import { MiniAppButton } from "../../components/mini-app/MiniAppLayout";
import { useOptionalMiniAppBusActions } from "../shared/bus/bus";

/**
 * Direct Settings entry to permanent account deletion in Identity Manager.
 * Rendered whenever Settings runs inside the app shell's mini-app bus.
 */
export function AccountSettings() {
  const busActions = useOptionalMiniAppBusActions();
  if (!busActions) {
    return null;
  }

  return (
    <fieldset className="app-settings-group">
      <legend>Account</legend>
      <p className="app-settings-hint">
        Permanently delete your Tearleads account, synced personal data, and
        local keys on this device.
      </p>
      <div>
        <MiniAppButton
          onClick={() =>
            busActions.openMiniApp({
              appId: "identity-manager",
              pathSegments: ["delete-account"],
            })
          }
          type="button"
          variant="danger"
        >
          Delete account
        </MiniAppButton>
      </div>
    </fieldset>
  );
}
