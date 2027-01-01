import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../components/mini-app/MiniAppLayout";
import { CalendarFormError } from "./CalendarFormParts";

/**
 * Asks before events are deleted. It cannot be closed while it deletes, and it
 * stays open with an error if that fails.
 */
export function CalendarDeletePrompt(params: {
  confirmLabel: string;
  heading: string;
  message: ReactNode;
  onCancel: () => void;
  onConfirm: () => Promise<boolean>;
  renderChoices?: (deleting: boolean) => ReactNode;
}) {
  const titleId = useId();
  const messageId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const deletingRef = useRef(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCancel = () => {
    if (!deletingRef.current) params.onCancel();
  };
  useModalEscapeAndFocusRestore(handleCancel, cancelButtonRef);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    setError(null);
    try {
      if (!(await params.onConfirm())) {
        setError("Could not delete event. Please try again.");
      }
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-describedby={messageId}
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <MiniAppModalForm
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
        >
          <h2 id={titleId}>{params.heading}</h2>
          <p id={messageId}>{params.message}</p>
          {params.renderChoices?.(deleting)}
          <CalendarFormError message={error} />
          <MiniAppActions>
            <MiniAppButton
              disabled={deleting}
              onClick={handleCancel}
              ref={cancelButtonRef}
              type="button"
            >
              Cancel
            </MiniAppButton>
            <MiniAppButton loading={deleting} type="submit" variant="danger">
              {params.confirmLabel}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
