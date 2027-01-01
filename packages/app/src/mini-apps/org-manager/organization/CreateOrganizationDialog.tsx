import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ORG_MANAGER_BUSY_LABELS } from "../grants/busyLabels";
import { ORG_MANAGER_LABELS } from "../labels";
import { OrgManagerNameDialog } from "../OrgManagerNameDialog";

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

  return (
    <OrgManagerNameDialog
      busy={creating}
      busyOverlay={{
        description: ORG_MANAGER_BUSY_LABELS.creatingOrganizationDescription,
        label: ORG_MANAGER_LABELS.creatingOrganization,
      }}
      error={error}
      layer="viewport"
      name={organizationNameDraft}
      nameLabel={ORG_MANAGER_LABELS.organizationName}
      onCancel={closeCreateOrganizationDialog}
      onSubmit={() => createOrganization(organizationNameDraft)}
      setName={setOrganizationNameDraft}
      title={ORG_MANAGER_LABELS.newOrganizationAction}
    />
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
