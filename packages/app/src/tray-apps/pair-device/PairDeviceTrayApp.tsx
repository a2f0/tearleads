import { formatShortDisplayId } from "@tearleads/client-sdk/engine-workflows";
import { useOptionalScreensaver } from "@tearleads/windowing";
import { type Dispatch, useCallback, useMemo, useReducer } from "react";
import { createPortal } from "react-dom";
import { QrCodeIcon } from "../../components/icons/themedIcons";
import type { PairedDeviceResult } from "../../components/identity/device-pairing/PairThisDevicePanel";
import { useAutoProvisioningStatus } from "../../identity/autoProvisioningStatus";
import { useCryptoSession } from "../../providers/crypto/CryptoSessionProvider";
import { useAccountDeletionLocked } from "../../providers/identity/accountDeletionLock";
import {
  type CompleteDevicePairingOptions,
  useIdentity,
} from "../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { useLog } from "../../providers/logging/LogProvider";
import { PairDeviceDialog } from "./PairDeviceDialog";
import {
  canApproveOtherDevice,
  canPairThisDevice,
  INITIAL_PAIR_DEVICE_STATE,
  type PairDeviceAvailability,
  type PairDeviceDirection,
  type PairDeviceEvent,
  reconcilePairDeviceState,
  transitionPairDeviceState,
} from "./pairDeviceState";

function useThisDeviceCompletionRunner(
  completeDevicePairing: ReturnType<
    typeof useIdentity
  >["completeDevicePairing"],
  dispatch: Dispatch<PairDeviceEvent>,
) {
  return useCallback(
    async (
      pairingId: string,
      targetFingerprint: string,
      options?: CompleteDevicePairingOptions,
    ) => {
      dispatch({ type: "begin-this-device-completion" });
      try {
        const outcome = await completeDevicePairing(
          pairingId,
          targetFingerprint,
          options,
        );
        if (outcome.status !== "paired") {
          dispatch({ type: "end-this-device-completion" });
        }
        return outcome;
      } catch (error: unknown) {
        dispatch({ type: "end-this-device-completion" });
        throw error;
      }
    },
    [completeDevicePairing, dispatch],
  );
}

function PairDeviceTrayControl({
  availability,
  completeDevicePairing,
  localIdentitySwitchingAvailable,
  onApprovedOtherDevice,
  onPairedThisDevice,
}: {
  readonly availability: PairDeviceAvailability;
  readonly completeDevicePairing: ReturnType<
    typeof useIdentity
  >["completeDevicePairing"];
  readonly localIdentitySwitchingAvailable: boolean;
  readonly onApprovedOtherDevice: (deviceId: string) => void;
  readonly onPairedThisDevice: (result: PairedDeviceResult) => void;
}) {
  const [state, dispatch] = useReducer(
    transitionPairDeviceState,
    INITIAL_PAIR_DEVICE_STATE,
  );

  // Close in the same commit when availability drops or the identity changes,
  // and persist the closure so an A -> B -> A round trip never silently reopens.
  const effectiveState = reconcilePairDeviceState(state, availability);
  if (effectiveState !== state) {
    dispatch({ ...availability, type: "reconcile" });
  }

  const approveAvailable = canApproveOtherDevice(availability);
  const visible =
    approveAvailable ||
    canPairThisDevice(availability) ||
    effectiveState.status !== "closed";

  const open = useCallback(() => {
    dispatch({ ...availability, type: "open" });
  }, [availability]);
  const close = useCallback(() => {
    dispatch({ type: "close" });
  }, []);
  const switchDirection = useCallback(
    (direction: PairDeviceDirection) => {
      dispatch({ ...availability, direction, type: "switch-direction" });
    },
    [availability],
  );
  const runCompleteThisDevicePairing = useThisDeviceCompletionRunner(
    completeDevicePairing,
    dispatch,
  );
  const handlePairedThisDevice = useCallback(
    (result: PairedDeviceResult) => {
      dispatch({
        deviceId: result.deviceId,
        pairedIdentity: result.signingFingerprint,
        type: "paired-this-device",
        userId: result.userId,
      });
      onPairedThisDevice(result);
    },
    [onPairedThisDevice],
  );

  if (!visible) {
    return null;
  }

  return (
    <>
      <button
        aria-haspopup="dialog"
        aria-label="Pair Device"
        className="tearleads-action-button icon-button"
        onClick={open}
        onContextMenu={close}
        title="Pair Device"
        type="button"
      >
        <QrCodeIcon aria-hidden="true" size={18} />
      </button>
      {effectiveState.status !== "closed" &&
        createPortal(
          <PairDeviceDialog
            canApprove={approveAvailable}
            isAuthenticated={availability.isAuthenticated}
            localIdentitySwitchingAvailable={localIdentitySwitchingAvailable}
            onApprovedOtherDevice={onApprovedOtherDevice}
            onClose={close}
            onCompleteThisDevicePairing={runCompleteThisDevicePairing}
            onPairedThisDevice={handlePairedThisDevice}
            onSwitchDirection={switchDirection}
            state={effectiveState}
          />,
          document.body,
        )}
    </>
  );
}

/**
 * The Pair Device tray app. Supports public-key device pairing in both
 * directions without ever moving the recovery phrase:
 *
 * - **Pair another device**: scan or paste a new device's pairing code, verify
 *   its SAS code, and approve it whenever an unlocked, authenticated identity
 *   is active (including seedless paired installs).
 * - **Pair this device**: display a QR code and pairing code so another
 *   signed-in device can approve and sign this device in, whether keyless,
 *   signed out, removed, or switching from another identity.
 */
export function PairDeviceTrayApp() {
  const {
    completeDevicePairing,
    identityTransitionInFlight,
    localIdentityRestoreSettled,
    localIdentitySwitchingAvailable,
    signingFingerprint,
  } = useIdentity();
  const { isAuthenticated } = useCryptoSession();
  const { isLocked } = useLocalKeyringLock();
  const accountDeletionLocked = useAccountDeletionLocked();
  const { generation, onboarding } = useAutoProvisioningStatus();
  const screensaverActive = useOptionalScreensaver()?.isActive ?? false;
  const { log } = useLog();

  const onboardingBusy =
    onboarding !== null &&
    onboarding !== undefined &&
    ("request" in onboarding.state ||
      onboarding.state.status === "confirming-backup");
  const blocked =
    isLocked ||
    accountDeletionLocked ||
    screensaverActive ||
    !localIdentityRestoreSettled ||
    generation.status === "running" ||
    onboardingBusy;

  const onApprovedOtherDevice = useCallback(
    (deviceId: string) => {
      log(`Paired device ${formatShortDisplayId(deviceId)}`);
    },
    [log],
  );

  const onPairedThisDevice = useCallback(
    (result: PairedDeviceResult) => {
      log(`Paired this device (${formatShortDisplayId(result.deviceId)})`);
    },
    [log],
  );

  const availability = useMemo<PairDeviceAvailability>(
    () => ({
      blocked,
      identityTransitionInFlight,
      isAuthenticated,
      signingFingerprint,
    }),
    [blocked, identityTransitionInFlight, isAuthenticated, signingFingerprint],
  );

  return (
    <PairDeviceTrayControl
      availability={availability}
      completeDevicePairing={completeDevicePairing}
      localIdentitySwitchingAvailable={localIdentitySwitchingAvailable}
      onApprovedOtherDevice={onApprovedOtherDevice}
      onPairedThisDevice={onPairedThisDevice}
    />
  );
}
