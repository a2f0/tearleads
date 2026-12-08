import { useCallback, useId, useRef, useState } from "react";
import {
  MiniAppModalBackdrop,
  type MiniAppModalLayer,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../mini-app/MiniAppLayout";
import { ApproveDevicePairingFlow } from "./ApproveDevicePairingFlow";

interface ApproveDevicePairingDialogProps {
  readonly isOpen: boolean;
  readonly layer?: MiniAppModalLayer | undefined;
  readonly onApproved?: ((deviceId: string) => void) | undefined;
  readonly onClose: () => void;
}

function ApproveDevicePairingDialogContent({
  layer = "raised",
  onApproved,
  onClose,
}: Omit<ApproveDevicePairingDialogProps, "isOpen">) {
  const [busy, setBusy] = useState(false);
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  const handleEscape = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);
  useModalEscapeAndFocusRestore(handleEscape, cancelRef);

  return (
    <MiniAppModalBackdrop
      layer={layer}
      onContextMenu={(event) => event.stopPropagation()}
      role="presentation"
    >
      <MiniAppModalPanel
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <ApproveDevicePairingFlow
          cancelRef={cancelRef}
          onApproved={onApproved}
          onBusyChange={setBusy}
          onClose={onClose}
          titleId={titleId}
        />
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function ApproveDevicePairingDialog({
  isOpen,
  layer,
  onApproved,
  onClose,
}: ApproveDevicePairingDialogProps) {
  if (!isOpen) return null;
  return (
    <ApproveDevicePairingDialogContent
      layer={layer}
      onApproved={onApproved}
      onClose={onClose}
    />
  );
}
