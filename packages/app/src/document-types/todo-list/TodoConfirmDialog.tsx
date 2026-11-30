import { type FormEvent, type ReactNode, useId, useRef } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../components/mini-app/MiniAppLayout";

// Asks before a removal. Rendered only while the view machine is confirming,
// and removals are local CRDT edits with no round-trip, so there is no busy
// state to guard.
export function TodoConfirmDialog(params: {
  children: ReactNode;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
  title: string;
}) {
  const { children, confirmLabel, onCancel, onConfirm, title } = params;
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
          <h2 id={titleId}>{title}</h2>
          <p id={messageId}>{children}</p>
          <MiniAppActions>
            <MiniAppButton
              onClick={onCancel}
              ref={cancelButtonRef}
              type="button"
            >
              Cancel
            </MiniAppButton>
            <MiniAppButton type="submit" variant="danger">
              {confirmLabel}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
