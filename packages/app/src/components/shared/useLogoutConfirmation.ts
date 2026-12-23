import type { DomainScope, Session } from "@tearleads/client-sdk";
import { useCallback, useReducer } from "react";

import { purgeIdentityBlobStores } from "../../providers/identity/purgeIdentityBlobStores";
import { clearLocalFavoritesForScope } from "../../stores/favorites/localFavoritesStorage";
import { clearSecurityIncidentAcknowledgement } from "../../stores/security-incidents/securityIncidentAcknowledgement";
import { transitionLogoutDialog } from "./logoutDialogMachine";

export interface LogoutOptions {
  readonly keepLocalData: boolean;
}

/**
 * What a log out does with local data. An install that always wipes (a
 * paired or recovered device, which holds no root signing key) wipes whatever
 * was asked for: its dialog offers no choice, and no other caller may keep
 * the data either.
 */
export function resolveLogoutOptions(
  requested: LogoutOptions,
  alwaysWipesLocalData: boolean,
): LogoutOptions {
  return {
    keepLocalData: requested.keepLocalData && !alwaysWipesLocalData,
  };
}

interface ConfirmedLogoutInput extends LogoutOptions {
  readonly getSigningFingerprint: () => string | null;
  readonly log: (message: string) => void;
  readonly logError: (message: string, error: unknown) => void;
  readonly onAfterLocalLogout?: () => void;
  readonly onRemoteLogoutFailure?: () => void;
  readonly purgeWorker: (current: () => boolean) => Promise<void>;
  readonly resetPurchases?: () => Promise<void>;
  /**
   * Hears that the device keys go with the local data, or that they were not
   * deleted after all.
   */
  readonly onDeviceKeysDeleted?: ((deleted: boolean) => void) | undefined;
  readonly session: Pick<Session, "logoutRemote">;
  readonly signingFingerprint: string | null;
}

export function useLogoutConfirmationDialogState(scope: DomainScope) {
  const [dialog, send] = useReducer(transitionLogoutDialog, {
    status: "closed",
  });
  const requestLogout = useCallback(
    () => send({ type: "open", scope, request: Symbol() }),
    [scope],
  );
  const request =
    dialog.status === "open" && dialog.scope === scope ? dialog.request : null;
  const closeLogoutDialog = useCallback(() => {
    if (request) send({ type: "close", request });
  }, [request]);
  return { closeLogoutDialog, isOpen: request !== null, requestLogout };
}

async function destroyLocalSessionData(
  input: Pick<
    ConfirmedLogoutInput,
    "logError" | "onDeviceKeysDeleted" | "purgeWorker" | "signingFingerprint"
  > & { readonly current: () => boolean },
): Promise<void> {
  // Said before it is done: a sign-in that is asked for meanwhile waits for the
  // emptied database, and is one for an install without device keys.
  input.onDeviceKeysDeleted?.(true);
  try {
    await input.purgeWorker(input.current);
  } catch (error: unknown) {
    input.logError("Failed to wipe local database", error);
    if (input.current()) input.onDeviceKeysDeleted?.(false);
  }

  if (input.current() && input.signingFingerprint) {
    try {
      await purgeIdentityBlobStores(input.signingFingerprint, input.current);
    } catch (error: unknown) {
      input.logError("Failed to wipe local blob store", error);
    }
    if (input.current()) {
      clearLocalFavoritesForScope(input.signingFingerprint);
      clearSecurityIncidentAcknowledgement(input.signingFingerprint);
    }
  }
}

function startBestEffortPurchasesReset(
  resetPurchases: () => Promise<void>,
  logError: ConfirmedLogoutInput["logError"],
): void {
  const report = (error: unknown) => {
    logError("Failed to reset purchases identity on logout", error);
  };
  try {
    void Promise.resolve(resetPurchases()).catch(report);
  } catch (error: unknown) {
    report(error);
  }
}

export async function runConfirmedLogout(
  input: ConfirmedLogoutInput,
): Promise<boolean> {
  let cleanupCurrent: (() => boolean) | undefined;
  try {
    const remoteLoggedOut = await input.session.logoutRemote(
      async (current) => {
        if (
          input.getSigningFingerprint() !== input.signingFingerprint ||
          !current()
        )
          return;
        cleanupCurrent = current;
        input.onAfterLocalLogout?.();
        if (!input.keepLocalData && current())
          await destroyLocalSessionData({ ...input, current });
        if (input.resetPurchases && current()) {
          // Best-effort provider reset: never block local data wipe or logout
          // completion on a slow or offline RevenueCat network call.
          startBestEffortPurchasesReset(input.resetPurchases, input.logError);
        }
      },
    );
    if (cleanupCurrent?.()) {
      if (remoteLoggedOut) input.log("Logged out");
      else input.onRemoteLogoutFailure?.();
    }
    return remoteLoggedOut;
  } catch (error: unknown) {
    if (cleanupCurrent?.()) {
      input.logError("Failed to log out", error);
      input.onRemoteLogoutFailure?.();
    }
    return false;
  }
}
