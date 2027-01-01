import { type ComponentProps, useId, useRef } from "react";
import {
  MiniAppField,
  MiniAppFormDialog,
  MiniAppInput,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { ORG_MANAGER_LABELS } from "./labels";

type FormDialogProps = ComponentProps<typeof MiniAppFormDialog>;

/** Asks for the name of something to create; a blank one cannot be submitted. */
export function OrgManagerNameDialog({
  allowed = true,
  busy,
  error,
  name,
  nameLabel,
  setName,
  ...dialog
}: Pick<
  FormDialogProps,
  "busyOverlay" | "layer" | "onCancel" | "onSubmit" | "title"
> & {
  /** Whether the reader may create one at all. */
  allowed?: boolean | undefined;
  busy: boolean;
  error: string | null;
  name: string;
  nameLabel: string;
  setName: (name: string) => void;
}) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <MiniAppFormDialog
      {...dialog}
      busy={busy}
      cancelLabel={ORG_MANAGER_LABELS.cancel}
      initialFocusRef={inputRef}
      submitDisabled={!allowed || name.trim().length === 0}
      submitLabel={ORG_MANAGER_LABELS.create}
    >
      {error && (
        <MiniAppStatus className="org-manager-error" tone="error">
          {error}
        </MiniAppStatus>
      )}
      <MiniAppField>
        <label htmlFor={inputId}>{nameLabel}</label>
        <MiniAppInput
          id={inputId}
          ref={inputRef}
          aria-label={nameLabel}
          disabled={!allowed || busy}
          onChange={(event) => setName(event.target.value)}
          value={name}
        />
      </MiniAppField>
    </MiniAppFormDialog>
  );
}
