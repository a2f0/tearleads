import { ORG_MANAGER_BUSY_LABELS } from "../grants/busyLabels";
import { ORG_MANAGER_LABELS } from "../labels";
import { OrgManagerNameDialog } from "../OrgManagerNameDialog";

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

export function CreateGroupDialog({
  canCreateGroup,
  closeCreateGroupDialog,
  createGroup,
  error,
  groupNameDraft,
  isOpen,
  mutating,
  setGroupNameDraft,
}: CreateGroupDialogProps) {
  return isOpen ? (
    <OrgManagerNameDialog
      allowed={canCreateGroup}
      busy={mutating}
      busyOverlay={{
        description: ORG_MANAGER_BUSY_LABELS.creatingGroupDescription,
        label: ORG_MANAGER_BUSY_LABELS.creatingGroup,
      }}
      error={error}
      name={groupNameDraft}
      nameLabel={ORG_MANAGER_LABELS.groupName}
      onCancel={closeCreateGroupDialog}
      onSubmit={createGroup}
      setName={setGroupNameDraft}
      title={ORG_MANAGER_LABELS.newGroupAction}
    />
  ) : null;
}
