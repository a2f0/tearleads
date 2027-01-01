import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import {
  MiniAppConfirmDialog,
  MiniAppModalHighlight,
} from "../../../components/mini-app/MiniAppLayout";
import { ORG_MANAGER_BUSY_LABELS } from "../grants/busyLabels";
import { groupDisplayName, ORG_MANAGER_LABELS } from "../labels";
import { GROUP_LABELS } from "./groupLabels";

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
    <MiniAppConfirmDialog
      busy={deleting}
      busyOverlay={{
        description: ORG_MANAGER_BUSY_LABELS.deletingGroupDescription,
        label: ORG_MANAGER_BUSY_LABELS.deletingGroup,
      }}
      cancelLabel={ORG_MANAGER_LABELS.cancel}
      onCancel={onCancel}
      onSubmit={onConfirm}
      submitDisabled={disabled}
      submitLabel={ORG_MANAGER_LABELS.deleteGroupAction}
      submitVariant="danger"
      title={ORG_MANAGER_LABELS.deleteGroupAction}
    >
      {GROUP_LABELS.deleteConfirmationMessageLead}{" "}
      <MiniAppModalHighlight>{groupDisplayName(group)}</MiniAppModalHighlight>
      {GROUP_LABELS.deleteConfirmationMessageTail}
    </MiniAppConfirmDialog>
  );
}
