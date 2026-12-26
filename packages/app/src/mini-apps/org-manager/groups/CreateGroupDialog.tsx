import { type FormEvent, useId, useRef } from "react";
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

interface CreateGroupDialogProps {
  canCreateGroup: boolean;
  closeCreateGroupDialog: () => void;
  createGroup: () => void;
  error: string | null;
  groupNameDraft: string;
  isOpen: boolean;
  mutating: boolean;
  setGroupNameDraft: (groupName: string) => void;
}

export function CreateGroupDialog(props: CreateGroupDialogProps) {
  return props.isOpen ? <CreateGroupDialogContent {...props} /> : null;
}

function CreateGroupDialogContent({
  canCreateGroup,
  closeCreateGroupDialog,
  createGroup,
  error,
  groupNameDraft,
  mutating,
  setGroupNameDraft,
}: CreateGroupDialogProps) {
  const inputId = useId();
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  useModalEscapeAndFocusRestore(closeCreateGroupDialog, inputRef, {
    escapeDisabled: mutating,
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canCreateGroup || mutating || groupNameDraft.trim().length === 0) {
      return;
    }

    createGroup();
  };

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        role="dialog"
        aria-labelledby={titleId}
        aria-modal="true"
      >
        <MiniAppModalForm onSubmit={handleSubmit}>
          <h2 id={titleId}>{ORG_MANAGER_LABELS.newGroupAction}</h2>
          {error && (
            <MiniAppStatus className="org-manager-error" tone="error">
              {error}
            </MiniAppStatus>
          )}
          <MiniAppField>
            <label htmlFor={inputId}>{ORG_MANAGER_LABELS.groupName}</label>
            <MiniAppInput
              id={inputId}
              ref={inputRef}
              aria-label={ORG_MANAGER_LABELS.groupName}
              disabled={!canCreateGroup || mutating}
              onChange={(event) => setGroupNameDraft(event.target.value)}
              value={groupNameDraft}
            />
          </MiniAppField>
          <MiniAppActions>
            <MiniAppButton disabled={mutating} onClick={closeCreateGroupDialog}>
              {ORG_MANAGER_LABELS.cancel}
            </MiniAppButton>
            <MiniAppButton
              disabled={
                !canCreateGroup ||
                mutating ||
                groupNameDraft.trim().length === 0
              }
              type="submit"
            >
              {ORG_MANAGER_LABELS.create}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
        {mutating && (
          <MiniAppModalBusyOverlay
            description={ORG_MANAGER_BUSY_LABELS.creatingGroupDescription}
            label={ORG_MANAGER_BUSY_LABELS.creatingGroup}
          />
        )}
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
