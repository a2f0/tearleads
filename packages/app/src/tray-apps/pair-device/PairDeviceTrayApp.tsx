import { QrCodeIcon } from "@phosphor-icons/react/dist/csr/QrCode";
import { useOptionalScreensaver } from "@tearleads/windowing";
import { useCallback, useId, useReducer, useRef } from "react";
import { createPortal } from "react-dom";
import { RecoveryKeyDisclosureDialog } from "../../components/identity/recovery-key/RecoveryKeyDisclosureDialog";
import { RecoveryKeyQrCode } from "../../components/identity/recovery-key/RecoveryKeyQrCode";
import { RECOVERY_KEY_DISCLOSURES } from "../../components/identity/recovery-key/recoveryKeyDisclosure";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../components/mini-app/MiniAppLayout";
import { useAutoProvisioningStatus } from "../../identity/autoProvisioningStatus";
import { useRecoveryKeyPrivacy } from "../../identity/useRecoveryKeyPrivacy";
import { useIdentity } from "../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { useLog } from "../../providers/logging/LogProvider";
import {
  INITIAL_PAIR_DEVICE_STATE,
  reconcilePairDeviceState,
  transitionPairDeviceState,
} from "./pairDeviceState";
import "./PairDeviceTrayApp.css";

function PairDeviceQrDialog({
  onClose,
  seedPhrase,
}: {
  readonly onClose: () => void;
  readonly seedPhrase: string;
}) {
  const titleId = useId();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  useModalEscapeAndFocusRestore(onClose, closeButtonRef);

  return (
    <MiniAppModalBackdrop layer="viewport" role="presentation">
      <MiniAppModalPanel
        aria-labelledby={titleId}
        aria-modal="true"
        className="pair-device-dialog"
        role="dialog"
      >
        <h2 id={titleId}>Pair Device</h2>
        <RecoveryKeyQrCode seedPhrase={seedPhrase} />
        <MiniAppActions>
          <MiniAppButton onClick={onClose} ref={closeButtonRef} type="button">
            Close
          </MiniAppButton>
        </MiniAppActions>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

/**
 * The Pair Device trigger and its confirmation / QR dialogs, decoupled from
 * runtime providers so tests can drive availability and identity transitions
 * directly as well as through the full app runtime.
 */
function PairDeviceTrayControl({
  available,
  onRevealed,
  seedPhrase,
  signingFingerprint,
}: {
  readonly available: boolean;
  readonly onRevealed?: (() => void) | undefined;
  readonly seedPhrase: string | null;
  readonly signingFingerprint: string | null;
}) {
  const [state, dispatch] = useReducer(
    transitionPairDeviceState,
    INITIAL_PAIR_DEVICE_STATE,
  );
  const canDisclose =
    available && seedPhrase !== null && signingFingerprint !== null;

  // Revoke in the same commit when availability drops or the identity changes,
  // before a different identity's QR code can reach the screen, and persist the
  // closure so an A -> B -> A round trip or unlock never silently re-reveals.
  const effectiveState = reconcilePairDeviceState(state, {
    available: canDisclose,
    signingFingerprint,
  });
  if (effectiveState !== state) {
    dispatch({
      available: canDisclose,
      signingFingerprint,
      type: "reconcile",
    });
  }

  useRecoveryKeyPrivacy(() => {
    dispatch({ type: "privacyHide" });
  });

  const open = useCallback(() => {
    dispatch({
      available: canDisclose,
      signingFingerprint,
      type: "open",
    });
  }, [canDisclose, signingFingerprint]);

  const close = useCallback(() => {
    dispatch({ type: "close" });
  }, []);

  const confirm = useCallback(() => {
    if (
      !canDisclose ||
      effectiveState.status !== "confirming" ||
      effectiveState.authorizedIdentity !== signingFingerprint
    ) {
      dispatch({ type: "close" });
      return;
    }
    dispatch({
      available: canDisclose,
      signingFingerprint,
      type: "confirm",
    });
    onRevealed?.();
  }, [canDisclose, effectiveState, onRevealed, signingFingerprint]);

  if (!canDisclose) {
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
      {effectiveState.status === "confirming" &&
        createPortal(
          <RecoveryKeyDisclosureDialog
            key={effectiveState.authorizedIdentity}
            layer="viewport"
            onCancel={close}
            onConfirm={confirm}
            pendingDisclosure="qr"
          />,
          document.body,
        )}
      {effectiveState.status === "revealed" &&
        createPortal(
          <PairDeviceQrDialog onClose={close} seedPhrase={seedPhrase} />,
          document.body,
        )}
    </>
  );
}

/**
 * The Pair Device tray app. Shows a QR code for the active identity's recovery
 * key behind the same typed acknowledgement and privacy-hide guards as
 * Identity Manager, and hides whenever no seed-backed identity is unlocked and
 * ready.
 */
export function PairDeviceTrayApp() {
  const { identityTransitionInFlight, seedPhrase, signingFingerprint } =
    useIdentity();
  const { isLocked } = useLocalKeyringLock();
  const { onboarding } = useAutoProvisioningStatus();
  const screensaverActive = useOptionalScreensaver()?.isActive ?? false;
  const { log } = useLog();

  const available =
    seedPhrase !== null &&
    signingFingerprint !== null &&
    !isLocked &&
    !identityTransitionInFlight &&
    !screensaverActive &&
    onboarding?.state.status !== "confirming-backup";

  const onRevealed = useCallback(() => {
    log(
      RECOVERY_KEY_DISCLOSURES.qr.successLog ??
        RECOVERY_KEY_DISCLOSURES.qr.successStatus,
    );
  }, [log]);

  return (
    <PairDeviceTrayControl
      available={available}
      onRevealed={onRevealed}
      seedPhrase={seedPhrase}
      signingFingerprint={signingFingerprint}
    />
  );
}
