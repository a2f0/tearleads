import {
  type FormEvent,
  type ReactNode,
  type RefObject,
  useId,
  useRef,
} from "react";
import { MiniAppButton } from "../controls/MiniAppButton";
import { MiniAppActions } from "../layout/MiniAppToolbar";
import {
  MiniAppModalBackdrop,
  MiniAppModalBusyOverlay,
  MiniAppModalForm,
  type MiniAppModalLayer,
  MiniAppModalPanel,
} from "./MiniAppModal";
import { useModalEscapeAndFocusRestore } from "./useModalEscapeAndFocusRestore";

interface MiniAppDialogProps {
  /** Locks Cancel, Escape, and the submit button while the action runs. */
  readonly busy?: boolean | undefined;
  /** Covers the form while `busy`; without it the locked form stays in view. */
  readonly busyOverlay?:
    | { readonly description?: string; readonly label: string }
    | undefined;
  readonly cancelLabel: string;
  readonly children: ReactNode;
  readonly layer?: MiniAppModalLayer | undefined;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
  /** Withholds only the submit button: the reader can still leave. */
  readonly submitDisabled?: boolean | undefined;
  readonly submitLabel: string;
  readonly submitVariant?: "danger" | undefined;
  readonly title: string;
}

/**
 * A modal that asks for one thing: a title, its content, and a Cancel / submit
 * pair. Mount it to open it, since opening is what moves focus into it.
 */
export function MiniAppFormDialog({
  busy = false,
  busyOverlay,
  cancelLabel,
  children,
  describedBy,
  initialFocusRef,
  layer = "section",
  onCancel,
  onSubmit,
  submitDisabled = false,
  submitLabel,
  submitVariant,
  title,
}: MiniAppDialogProps & {
  /** The id of the content that describes the dialog, if one element does. */
  readonly describedBy?: string | undefined;
  /** Takes focus on opening. Cancel does by default, the safe answer. */
  readonly initialFocusRef?: RefObject<HTMLElement | null> | undefined;
}) {
  const titleId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const locked = busy || submitDisabled;
  useModalEscapeAndFocusRestore(onCancel, initialFocusRef ?? cancelButtonRef, {
    escapeDisabled: busy,
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!locked) {
      onSubmit();
    }
  };

  return (
    <MiniAppModalBackdrop layer={layer} role="presentation">
      <MiniAppModalPanel
        role="dialog"
        aria-describedby={describedBy}
        aria-labelledby={titleId}
        aria-modal="true"
      >
        <MiniAppModalForm onSubmit={handleSubmit}>
          <h2 id={titleId}>{title}</h2>
          {children}
          <MiniAppActions>
            <MiniAppButton
              ref={cancelButtonRef}
              disabled={busy}
              onClick={onCancel}
            >
              {cancelLabel}
            </MiniAppButton>
            <MiniAppButton
              disabled={locked}
              type="submit"
              variant={submitVariant}
            >
              {submitLabel}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
        {busy && busyOverlay && <MiniAppModalBusyOverlay {...busyOverlay} />}
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

/** A {@link MiniAppFormDialog} that puts one question, which describes it. */
export function MiniAppConfirmDialog({
  children,
  ...props
}: MiniAppDialogProps) {
  const messageId = useId();
  return (
    <MiniAppFormDialog {...props} describedBy={messageId}>
      <p id={messageId}>{children}</p>
    </MiniAppFormDialog>
  );
}
