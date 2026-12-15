import { type FormEvent, useCallback, useId, useRef, useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalPanel,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../mini-app/MiniAppLayout";
import type { LogoutOptions } from "./useLogoutConfirmation";
import "./LogoutConfirmationDialog.css";

interface LogoutConfirmationDialogProps {
  readonly isOpen: boolean;
  readonly busy: boolean;
  /**
   * The log out always destroys this device's local data, so the dialog
   * offers no choice to keep it. A paired or recovered device logs out this
   * way: it holds no root signing key, and what it would keep is the
   * account's data under a session it has just ended.
   */
  readonly alwaysWipesLocalData?: boolean | undefined;
  readonly onCancel: () => void;
  /**
   * Confirm logout. `keepLocalData` is the checkbox state: when `false` the
   * session's SQLite database and OPFS blob store are destroyed.
   */
  readonly onConfirm: (input: LogoutOptions) => void;
}

function LogoutConfirmationDialogContent({
  alwaysWipesLocalData = false,
  busy,
  onCancel,
  onConfirm,
}: Omit<LogoutConfirmationDialogProps, "isOpen">) {
  // Default to keeping local data so the destructive path is always an explicit
  // opt-out, never the accidental default. A device that always wipes has no
  // choice to make, and is told what the log out removes instead.
  const [keepLocalDataChoice, setKeepLocalData] = useState(true);
  const keepLocalData = keepLocalDataChoice && !alwaysWipesLocalData;
  const checkboxId = useId();
  const titleId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const handleEscape = useCallback(() => {
    if (!busy) {
      onCancel();
    }
  }, [busy, onCancel]);

  useModalEscapeAndFocusRestore(handleEscape, cancelButtonRef);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) {
      return;
    }

    onConfirm({ keepLocalData });
  };

  return (
    <MiniAppModalBackdrop layer="raised" role="presentation">
      <MiniAppModalPanel
        role="dialog"
        aria-labelledby={titleId}
        aria-modal="true"
      >
        <MiniAppModalForm onSubmit={handleSubmit}>
          <h2 id={titleId}>Log out</h2>
          <p>Log out of this session?</p>
          {!alwaysWipesLocalData && (
            <label
              className="mini-app-checkbox-label logout-confirmation-keep-data"
              htmlFor={checkboxId}
            >
              <MiniAppCheckbox
                id={checkboxId}
                checked={keepLocalData}
                disabled={busy}
                onChange={(event) => setKeepLocalData(event.target.checked)}
              />
              <span>Keep local data on this device</span>
            </label>
          )}
          {!keepLocalData && (
            <MiniAppStatus tone="error">
              This device's local database and stored files will be permanently
              destroyed.
              {alwaysWipesLocalData &&
                " The app will try to remove this device from your account's Devices list (otherwise remove it from another signed-in device), and the key it signs in with will be deleted: to use this account here again, pair this device again or restore your recovery key."}
            </MiniAppStatus>
          )}
          <MiniAppActions>
            <MiniAppButton
              disabled={busy}
              onClick={onCancel}
              ref={cancelButtonRef}
              type="button"
            >
              Cancel
            </MiniAppButton>
            <MiniAppButton
              loading={busy}
              type="submit"
              variant={keepLocalData ? "default" : "danger"}
            >
              {busy ? "Logging out..." : "Log Out"}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function LogoutConfirmationDialog({
  isOpen,
  ...props
}: LogoutConfirmationDialogProps) {
  if (!isOpen) {
    return null;
  }

  return <LogoutConfirmationDialogContent {...props} />;
}
