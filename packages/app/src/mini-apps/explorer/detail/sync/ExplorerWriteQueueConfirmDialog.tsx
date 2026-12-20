import { useId, useRef } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalHighlight,
  MiniAppModalPanel,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../../labels";

export type WriteQueueDiscardMode =
  | "local-edits"
  | "local-copy"
  | "blocked-folder";

export type WriteQueueConfirmMode = WriteQueueDiscardMode | "cancel-move";

function getConfirmDialogCopy(mode: WriteQueueConfirmMode): {
  readonly action: string;
  readonly body: string;
  readonly dismiss?: string;
  readonly title: string;
} {
  switch (mode) {
    case "local-copy":
      return {
        action: EXPLORER_LABELS.writeQueueDiscardLocalCopyAction,
        body: EXPLORER_LABELS.writeQueueDiscardLocalCopyConfirmBody,
        title: EXPLORER_LABELS.writeQueueDiscardLocalCopyConfirmTitle,
      };
    case "blocked-folder":
      return {
        action: EXPLORER_LABELS.writeQueueDiscardBlockedFolderAction,
        body: EXPLORER_LABELS.writeQueueDiscardBlockedFolderConfirmBody,
        title: EXPLORER_LABELS.writeQueueDiscardBlockedFolderConfirmTitle,
      };
    case "local-edits":
      return {
        action: EXPLORER_LABELS.writeQueueDiscardAction,
        body: EXPLORER_LABELS.writeQueueDiscardConfirmBody,
        title: EXPLORER_LABELS.writeQueueDiscardConfirmTitle,
      };
    case "cancel-move":
      return {
        action: EXPLORER_LABELS.writeQueueCancelMoveAction,
        body: EXPLORER_LABELS.writeQueueCancelMoveConfirmBody,
        // "Cancel" beside "Cancel move" would not say which of the two it is.
        dismiss: EXPLORER_LABELS.writeQueueCancelMoveDismissAction,
        title: EXPLORER_LABELS.writeQueueCancelMoveConfirmTitle,
      };
  }
}

// The name of a shared folder is the warning that what waited can be read there.
function CancelMoveReturn({ path }: { path: string | undefined }) {
  if (!path) return <>{EXPLORER_LABELS.writeQueueCancelMoveReturnUnknown} </>;
  return (
    <>
      {EXPLORER_LABELS.writeQueueCancelMoveReturnPrefix}{" "}
      <MiniAppModalHighlight>{path}</MiniAppModalHighlight>.{" "}
    </>
  );
}

// The dialog names the object and states the consequence. Discarding deletes
// local work irreversibly, and cancelling a move sends what waited for it to
// the readers of the old folder. Both actions sit next to Retry in the row
// menu, so a mis-tap must not be able to do either.
export function WriteQueueConfirmDialog(params: {
  mode: WriteQueueConfirmMode;
  name: string;
  onCancel: () => void;
  onConfirm: () => void;
  /** Of a move: the path of the folder that has the item afterwards, if known. */
  returnPath?: string | undefined;
}) {
  const titleId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  useModalEscapeAndFocusRestore(params.onCancel, cancelButtonRef);
  const copy = getConfirmDialogCopy(params.mode);
  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        role="dialog"
        aria-labelledby={titleId}
        aria-modal="true"
      >
        <MiniAppModalForm
          onSubmit={(event) => {
            event.preventDefault();
            params.onConfirm();
          }}
        >
          <h2 id={titleId}>{copy.title}</h2>
          <MiniAppStatus>
            <MiniAppModalHighlight>{params.name}</MiniAppModalHighlight>
            {" — "}
            {params.mode === "cancel-move" ? (
              <CancelMoveReturn path={params.returnPath} />
            ) : null}
            {copy.body}
          </MiniAppStatus>
          <MiniAppActions>
            <MiniAppButton ref={cancelButtonRef} onClick={params.onCancel}>
              {copy.dismiss ?? "Cancel"}
            </MiniAppButton>
            <MiniAppButton type="submit" variant="danger">
              {copy.action}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
