import { MiniAppConfirmDialog } from "../../../../components/mini-app/MiniAppLayout";
import {
  EXPLORER_LABELS,
  getExplorerDetachLinkedContainerConfirmTitle,
} from "../../labels";

// Confirms detaching a document from one of its linked folders; the unlink
// only runs from the confirm button. The dialog stays open, busy, until the
// unlink settles so a second confirm cannot queue another one.
export function ExplorerDetachLinkedContainerDialog({
  busy,
  containerLabel,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  containerLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <MiniAppConfirmDialog
      busy={busy}
      cancelLabel={EXPLORER_LABELS.linkedContainerDetachCancelAction}
      onCancel={onCancel}
      onSubmit={onConfirm}
      submitLabel={
        busy
          ? EXPLORER_LABELS.linkedContainerDetachingAction
          : EXPLORER_LABELS.linkedContainerDetachAction
      }
      title={getExplorerDetachLinkedContainerConfirmTitle(containerLabel)}
    >
      {EXPLORER_LABELS.linkedContainerDetachConfirmBody}
    </MiniAppConfirmDialog>
  );
}
