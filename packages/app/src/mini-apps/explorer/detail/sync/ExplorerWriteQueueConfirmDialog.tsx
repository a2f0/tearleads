import {
  MiniAppFormDialog,
  MiniAppModalHighlight,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../../labels";
import {
  getCancelMoveQuestion,
  getConfirmPlaceQuestion,
} from "../../shared/writeQueueLabels";

export type WriteQueueDiscardMode =
  "local-edits" | "local-copy" | "blocked-folder";

export type WriteQueueConfirmMode =
  WriteQueueDiscardMode | "cancel-move" | "confirm-place";

const DISCARD_LABELS = {
  "blocked-folder": "writeQueueDiscardBlockedFolder",
  "local-copy": "writeQueueDiscardLocalCopy",
  "local-edits": "writeQueueDiscard",
} as const satisfies Record<WriteQueueDiscardMode, string>;

function getConfirmDialogCopy(
  mode: WriteQueueConfirmMode,
  returnPath = "",
  verifiedPath = "",
) {
  if (mode === "cancel-move") {
    return {
      ...getCancelMoveQuestion(returnPath),
      action: EXPLORER_LABELS.writeQueueCancelMoveAction,
    };
  }
  if (mode === "confirm-place") {
    return {
      ...getConfirmPlaceQuestion(verifiedPath),
      action: EXPLORER_LABELS.writeQueueConfirmPlaceAction,
    };
  }
  const label = DISCARD_LABELS[mode];
  return {
    action: EXPLORER_LABELS[`${label}Action` as const],
    body: EXPLORER_LABELS[`${label}ConfirmBody` as const],
    dismiss: "Cancel",
    title: EXPLORER_LABELS[`${label}ConfirmTitle` as const],
  };
}

// The dialog names the object and states the consequence. Discarding deletes
// local work irreversibly, cancelling a move sends what waited for it to the
// readers of the old folder, and confirming a changed folder location sends
// queued changes to the verified path's readers. All sit in the row menu, so
// a mis-tap must not be able to run them without confirmation.
export function WriteQueueConfirmDialog(params: {
  mode: WriteQueueConfirmMode;
  name: string;
  onCancel: () => void;
  onConfirm: () => void;
  /** Of a move: the path of the folder that has the item afterwards, if known. */
  returnPath?: string | undefined;
  /** Of a held place: the verified signed folder path to confirm sending to. */
  verifiedPath?: string | undefined;
}) {
  const copy = getConfirmDialogCopy(
    params.mode,
    params.returnPath,
    params.verifiedPath,
  );
  return (
    <MiniAppFormDialog
      cancelLabel={copy.dismiss}
      onCancel={params.onCancel}
      onSubmit={params.onConfirm}
      submitLabel={copy.action}
      submitVariant="danger"
      title={copy.title}
    >
      <MiniAppStatus>
        <MiniAppModalHighlight>{params.name}</MiniAppModalHighlight>
        {" — "}
        {copy.body}
      </MiniAppStatus>
    </MiniAppFormDialog>
  );
}
