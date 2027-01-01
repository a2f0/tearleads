import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import { type FormEvent, useId, useRef } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalBusyOverlay,
  MiniAppModalForm,
  MiniAppModalHighlight,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { ORG_MANAGER_BUSY_LABELS } from "../grants/busyLabels";
import { groupDisplayName, ORG_MANAGER_LABELS } from "../labels";
import { GROUP_LABELS } from "./groupLabels";

function DeleteGroupConfirmationDialogOpen({
  deleting,
  disabled,
  group,
  onCancel,
  onConfirm,
}: {
  deleting: boolean;
  disabled: boolean;
  group: OrganizationGroupSummary;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const messageId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  useModalEscapeAndFocusRestore(onCancel, cancelButtonRef, {
    escapeDisabled: deleting,
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!disabled) {
      onConfirm();
    }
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
          <h2 id={titleId}>{ORG_MANAGER_LABELS.deleteGroupAction}</h2>
          <p id={messageId}>
            {GROUP_LABELS.deleteConfirmationMessageLead}{" "}
            <MiniAppModalHighlight>
              {groupDisplayName(group)}
            </MiniAppModalHighlight>
            {GROUP_LABELS.deleteConfirmationMessageTail}
          </p>
          <MiniAppActions>
            <MiniAppButton
              ref={cancelButtonRef}
              disabled={deleting}
              onClick={onCancel}
              type="button"
            >
              {ORG_MANAGER_LABELS.cancel}
            </MiniAppButton>
            <MiniAppButton disabled={disabled} type="submit" variant="danger">
              {ORG_MANAGER_LABELS.deleteGroupAction}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
        {deleting && (
          <MiniAppModalBusyOverlay
            description={ORG_MANAGER_BUSY_LABELS.deletingGroupDescription}
            label={ORG_MANAGER_BUSY_LABELS.deletingGroup}
          />
        )}
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function DeleteGroupConfirmationDialog({
  deleting,
  disabled,
  group,
  onCancel,
  onConfirm,
}: {
  deleting: boolean;
  disabled: boolean;
  group: OrganizationGroupSummary | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!group) {
    return null;
  }

  return (
    <DeleteGroupConfirmationDialogOpen
      deleting={deleting}
      disabled={disabled}
      group={group}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
