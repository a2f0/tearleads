import type { DocumentAttachment } from "@tearleads/client-sdk";
import { type FormEvent, useCallback, useId, useRef, useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalHighlight,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../components/mini-app/MiniAppLayout";
import { NOTE_DOCUMENT_LABELS } from "./noteDocumentLabels";

// Gates attachment removal behind a confirm dialog: the trash buttons only
// stage a pending slot, and the destructive store edit runs on confirm. The
// pending attachment is derived from the live list so a remote merge that drops
// the file also dismisses the prompt (never confirming a missing attachment).
export function useRemoveAttachmentConfirmation(
  attachments: readonly DocumentAttachment[],
  removeAttachment: (slotId: string) => void,
) {
  const [pendingRemovalSlotId, setPendingRemovalSlotId] = useState<
    string | null
  >(null);

  const pendingRemovalAttachment =
    pendingRemovalSlotId === null
      ? null
      : (attachments.find(
          (attachment) => attachment.slotId === pendingRemovalSlotId,
        ) ?? null);

  // Adjust state during render (React's recommended pattern over an effect) so
  // the prompt drops in the same commit its attachment vanishes — no extra
  // paint, no flash of an empty dialog.
  if (pendingRemovalSlotId !== null && pendingRemovalAttachment === null) {
    setPendingRemovalSlotId(null);
  }

  const requestRemoveAttachment = useCallback((slotId: string) => {
    setPendingRemovalSlotId(slotId);
  }, []);

  const cancelRemoveAttachment = useCallback(() => {
    setPendingRemovalSlotId(null);
  }, []);

  const confirmRemoveAttachment = useCallback(() => {
    if (pendingRemovalSlotId !== null) {
      removeAttachment(pendingRemovalSlotId);
    }
    setPendingRemovalSlotId(null);
  }, [removeAttachment, pendingRemovalSlotId]);

  return {
    cancelRemoveAttachment,
    confirmRemoveAttachment,
    pendingRemovalAttachment,
    requestRemoveAttachment,
  };
}

// Confirms removal of a single note attachment before the destructive store op
// runs. The caller renders this only while a removal is pending, so `attachment`
// is always present. Removing an attachment is a local CRDT edit with no async
// round-trip, so there is no busy/pending state to guard here.
export function RemoveAttachmentConfirmationDialog({
  attachment,
  onCancel,
  onConfirm,
}: {
  attachment: DocumentAttachment;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const messageId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);

  useModalEscapeAndFocusRestore(onCancel, cancelButtonRef);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onConfirm();
  };

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        role="dialog"
        aria-describedby={messageId}
        aria-labelledby={titleId}
        aria-modal="true"
      >
        <MiniAppModalForm onSubmit={handleSubmit}>
          <h2 id={titleId}>
            {NOTE_DOCUMENT_LABELS.removeAttachmentConfirmTitle}
          </h2>
          <p id={messageId}>
            {NOTE_DOCUMENT_LABELS.removeAttachmentConfirmMessageLead}{" "}
            <MiniAppModalHighlight>{attachment.name}</MiniAppModalHighlight>
            {NOTE_DOCUMENT_LABELS.removeAttachmentConfirmMessageTail}
          </p>
          <MiniAppActions>
            <MiniAppButton
              onClick={onCancel}
              ref={cancelButtonRef}
              type="button"
            >
              {NOTE_DOCUMENT_LABELS.removeAttachmentConfirmCancel}
            </MiniAppButton>
            <MiniAppButton type="submit" variant="danger">
              {NOTE_DOCUMENT_LABELS.removeAttachmentConfirmConfirm}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
