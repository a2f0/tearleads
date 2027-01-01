import { Menu, type MenuPosition } from "@tearleads/windowing";
import { useCallback, useEffect, useRef } from "react";
import { useAccountDeletionLocked } from "../../../providers/identity/accountDeletionLock";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../../providers/local-keyring/LocalKeyringLockProvider";
import { PaneContextMenuItems } from "./PaneContextMenuItems";

export function PaneMenu({
  surface,
  position,
  onClose,
}: {
  surface: "desktop" | "start";
  position: MenuPosition;
  onClose: () => void;
}) {
  const accountDeletionLocked = useAccountDeletionLocked();
  const {
    generateKey,
    generatingKey,
    identityTransitionInFlight,
    signingFingerprint,
  } = useIdentity();
  const localKeyringLock = useLocalKeyringLock();
  const hasSigningKeyPair = signingFingerprint !== null;
  const paneLocked = localKeyringLock.isLocked && !hasSigningKeyPair;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // The menu stays open, saying so, until the keys are there, as Lock's does.
  // One dismissed meanwhile must not close the menu that was opened after it.
  const generateKeyPair = useCallback(async () => {
    await generateKey();
    if (mounted.current) onClose();
  }, [generateKey, onClose]);

  return (
    <Menu position={position} onClose={onClose}>
      <PaneContextMenuItems
        surface={surface}
        generating={generatingKey}
        identityTransitionInFlight={
          identityTransitionInFlight || accountDeletionLocked
        }
        hasSigningKeyPair={hasSigningKeyPair}
        paneLocked={paneLocked}
        position={position}
        onClose={onClose}
        onGenerateKeyPair={generateKeyPair}
      />
    </Menu>
  );
}
