import { Menu, type MenuPosition } from "@tearleads/windowing";
import { useCallback, useState } from "react";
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
  const { generateKey, identityTransitionInFlight, signingFingerprint } =
    useIdentity();
  const localKeyringLock = useLocalKeyringLock();
  const hasSigningKeyPair = signingFingerprint !== null;
  const paneLocked = localKeyringLock.isLocked && !hasSigningKeyPair;
  const [generating, setGenerating] = useState(false);
  // The menu stays open, saying so, until the keys are there, as Lock's does.
  const generateKeyPair = useCallback(async () => {
    setGenerating(true);
    try {
      await generateKey();
    } finally {
      onClose();
    }
  }, [generateKey, onClose]);

  return (
    <Menu position={position} onClose={onClose}>
      <PaneContextMenuItems
        surface={surface}
        generating={generating}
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
