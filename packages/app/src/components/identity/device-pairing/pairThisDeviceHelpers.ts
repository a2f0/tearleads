import { type Dispatch, useCallback, useEffect, useRef } from "react";
import type {
  PairThisDeviceEvent,
  PairThisDeviceState,
} from "./pairThisDeviceState";

const COPY_RESET_MS = 2_000;

export function useCopyPairingToken(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
  mountedRef: { current: boolean },
) {
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    },
    [],
  );
  return useCallback(() => {
    if (state.status !== "awaiting-approval") return;
    const { pairingId, token } = state.pairing;
    const clipboard = navigator.clipboard;
    if (!clipboard) {
      dispatch({
        message:
          "Clipboard is unavailable here. Select and copy the pairing code above.",
        pairingId,
        type: "copy-failed",
      });
      return;
    }
    const request = Symbol("copy-pairing-code");
    void clipboard
      .writeText(token)
      .then(() => {
        if (!mountedRef.current) return;
        dispatch({ pairingId, request, type: "copied" });
        if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = setTimeout(() => {
          if (mountedRef.current) {
            dispatch({ pairingId, request, type: "copy-reset" });
          }
          copyResetTimerRef.current = null;
        }, COPY_RESET_MS);
      })
      .catch(() => {
        if (mountedRef.current) {
          dispatch({
            message:
              "Could not copy automatically. Select and copy the pairing code above.",
            pairingId,
            type: "copy-failed",
          });
        }
      });
  }, [dispatch, mountedRef, state]);
}

function accountSwitchGuidance(
  localIdentitySwitchingAvailable: boolean,
  variant: "awaiting" | "confirming",
): string {
  if (localIdentitySwitchingAvailable) {
    return variant === "awaiting"
      ? "Your current identity stays saved in Identity Manager. Pairing adds and switches to the approved account."
      : "Your current identity stays saved in Identity Manager; this device will switch to the account above.";
  }
  return variant === "awaiting"
    ? "Pairing will replace the current session in this pane with the approved account."
    : "This device will switch to the account above and replace the current session in this pane.";
}

export function resolveSwitchGuidance(input: {
  readonly allowIdentitySwitch: boolean;
  readonly currentSessionAuthenticated: boolean;
  readonly currentSigningFingerprint: string | null;
  readonly localIdentitySwitchingAvailable: boolean;
  readonly state: PairThisDeviceState;
}) {
  const {
    allowIdentitySwitch,
    currentSessionAuthenticated,
    currentSigningFingerprint,
    localIdentitySwitchingAvailable,
    state,
  } = input;
  const accountSwitchNotice =
    allowIdentitySwitch && currentSigningFingerprint !== null
      ? accountSwitchGuidance(localIdentitySwitchingAvailable, "awaiting")
      : null;
  const confirmingTarget =
    state.status === "confirming-approval" ? state.signingFingerprint : null;
  const alreadySignedInSameAccount =
    confirmingTarget !== null &&
    currentSessionAuthenticated &&
    currentSigningFingerprint === confirmingTarget;
  const confirmSwitchNotice =
    allowIdentitySwitch &&
    confirmingTarget !== null &&
    currentSigningFingerprint !== null &&
    currentSigningFingerprint !== confirmingTarget
      ? accountSwitchGuidance(localIdentitySwitchingAvailable, "confirming")
      : null;
  return {
    accountSwitchNotice,
    alreadySignedInSameAccount,
    confirmSwitchNotice,
  };
}
