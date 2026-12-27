import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppField,
  MiniAppInput,
  MiniAppModalBackdrop,
  MiniAppModalBusyOverlay,
  MiniAppModalForm,
  MiniAppModalPanel,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { ORG_MANAGER_BUSY_LABELS } from "../grants/busyLabels";
import { ORG_MANAGER_LABELS } from "../labels";

interface CreateOrganizationDialogProps {
  closeCreateOrganizationDialog: () => void;
  createOrganization: (organizationName: string) => void;
  creating: boolean;
  error: string | null;
  isOpen: boolean;
}

function CreateOrganizationDialogContent({
  closeCreateOrganizationDialog,
  createOrganization,
  creating,
  error,
}: Omit<CreateOrganizationDialogProps, "isOpen">) {
  const [organizationNameDraft, setOrganizationNameDraft] = useState("");
  const inputId = useId();
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  useModalEscapeAndFocusRestore(closeCreateOrganizationDialog, inputRef, {
    escapeDisabled: creating,
  });

  const canCreate = !creating && organizationNameDraft.trim().length > 0;
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canCreate) {
      return;
    }

    createOrganization(organizationNameDraft);
  };

  return (
    <MiniAppModalBackdrop layer="viewport" role="presentation">
      <MiniAppModalPanel
        role="dialog"
        aria-labelledby={titleId}
        aria-modal="true"
      >
        <MiniAppModalForm onSubmit={handleSubmit}>
          <h2 id={titleId}>{ORG_MANAGER_LABELS.newOrganizationAction}</h2>
          {error && (
            <MiniAppStatus className="org-manager-error" tone="error">
              {error}
            </MiniAppStatus>
          )}
          <MiniAppField>
            <label htmlFor={inputId}>
              {ORG_MANAGER_LABELS.organizationName}
            </label>
            <MiniAppInput
              id={inputId}
              ref={inputRef}
              aria-label={ORG_MANAGER_LABELS.organizationName}
              disabled={creating}
              onChange={(event) => setOrganizationNameDraft(event.target.value)}
              value={organizationNameDraft}
            />
          </MiniAppField>
          <MiniAppActions>
            <MiniAppButton
              disabled={creating}
              onClick={closeCreateOrganizationDialog}
              type="button"
            >
              {ORG_MANAGER_LABELS.cancel}
            </MiniAppButton>
            <MiniAppButton disabled={!canCreate} type="submit">
              {ORG_MANAGER_LABELS.create}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
        {creating && (
          <MiniAppModalBusyOverlay
            description={
              ORG_MANAGER_BUSY_LABELS.creatingOrganizationDescription
            }
            label={ORG_MANAGER_LABELS.creatingOrganization}
          />
        )}
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function CreateOrganizationDialog({
  isOpen,
  ...props
}: CreateOrganizationDialogProps) {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!isOpen || !mounted) {
    return null;
  }

  return createPortal(
    <CreateOrganizationDialogContent {...props} />,
    document.body,
  );
}
