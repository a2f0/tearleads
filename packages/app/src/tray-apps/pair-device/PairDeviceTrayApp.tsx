import { useOptionalScreensaver } from "@tearleads/windowing";
import { useCallback, useReducer } from "react";
import { createPortal } from "react-dom";
import { QrCodeIcon } from "../../components/icons/themedIcons";
import { ApproveDevicePairingDialog } from "../../components/identity/device-pairing/ApproveDevicePairingDialog";
import { useAutoProvisioningStatus } from "../../identity/autoProvisioningStatus";
import { useCryptoSession } from "../../providers/crypto/CryptoSessionProvider";
import { useIdentity } from "../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { useLog } from "../../providers/logging/LogProvider";
import {
  INITIAL_PAIR_DEVICE_STATE,
  reconcilePairDeviceState,
  transitionPairDeviceState,
} from "./pairDeviceState";

function PairDeviceTrayControl({
  available,
  onApproved,
  signingFingerprint,
}: {
  readonly available: boolean;
  readonly onApproved: (deviceId: string) => void;
  readonly signingFingerprint: string | null;
}) {
  const [state, dispatch] = useReducer(
    transitionPairDeviceState,
    INITIAL_PAIR_DEVICE_STATE,
  );
  const canPair = available && signingFingerprint !== null;

  // Close in the same commit when availability drops or the identity changes,
  // and persist the closure so an A -> B -> A round trip never silently reopens.
  const effectiveState = reconcilePairDeviceState(state, {
    available: canPair,
    signingFingerprint,
  });
  if (effectiveState !== state) {
    dispatch({
      available: canPair,
      signingFingerprint,
      type: "reconcile",
    });
  }

  const open = useCallback(() => {
    dispatch({
      available: canPair,
      signingFingerprint,
      type: "open",
    });
  }, [canPair, signingFingerprint]);

  const close = useCallback(() => {
    dispatch({ type: "close" });
  }, []);

  if (!canPair) {
    return null;
  }

  return (
    <>
      <button
        aria-haspopup="dialog"
        aria-label="Pair Device"
        className="tearleads-action-button tearleads-action-button--icon"
        onClick={open}
        onContextMenu={close}
        title="Pair Device"
        type="button"
      >
        <QrCodeIcon aria-hidden="true" size={18} />
      </button>
      {effectiveState.status === "open" &&
        createPortal(
          <ApproveDevicePairingDialog
            isOpen
            key={effectiveState.authorizedIdentity}
            layer="viewport"
            onApproved={onApproved}
            onClose={close}
          />,
          document.body,
        )}
    </>
  );
}

/**
 * The Pair Device tray app. Opens the public-key device pairing approval dialog
 * (scan or paste a new device's pairing code, verify the SAS code, and approve)
 * whenever an unlocked, authenticated identity is active — including seedless
 * paired installs that do not hold the recovery phrase.
 */
export function PairDeviceTrayApp() {
  const { identityTransitionInFlight, signingFingerprint } = useIdentity();
  const { isAuthenticated } = useCryptoSession();
  const { isLocked } = useLocalKeyringLock();
  const { onboarding } = useAutoProvisioningStatus();
  const screensaverActive = useOptionalScreensaver()?.isActive ?? false;
  const { log } = useLog();

  const available =
    isAuthenticated &&
    signingFingerprint !== null &&
    !isLocked &&
    !identityTransitionInFlight &&
    !screensaverActive &&
    onboarding?.state.status !== "confirming-backup";

  const onApproved = useCallback(
    (deviceId: string) => {
      log(`Paired device ${deviceId.slice(0, 8)}`);
    },
    [log],
  );

  return (
    <PairDeviceTrayControl
      available={available}
      onApproved={onApproved}
      signingFingerprint={signingFingerprint}
    />
  );
}
