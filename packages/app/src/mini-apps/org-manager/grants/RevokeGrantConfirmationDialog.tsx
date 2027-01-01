import { useId } from "react";
import {
  MiniAppFormDialog,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppInfoRow,
  MiniAppInfoTable,
} from "../../../components/mini-app/MiniAppTable";
import {
  getAccessLabel,
  getContainerDisplayLabel,
  getContainerDisplayTitle,
  getGrantPrincipalLabel,
} from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import { ORG_MANAGER_BUSY_LABELS } from "./busyLabels";
import type { NamedGrant } from "./namedGrants";

export function RevokeGrantConfirmationDialog({
  busy,
  grant,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  grant: NamedGrant | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const messageId = useId();
  if (!grant) {
    return null;
  }

  return (
    <MiniAppFormDialog
      busy={busy}
      busyOverlay={{
        description: ORG_MANAGER_BUSY_LABELS.revokingGrantDescription,
        label: ORG_MANAGER_BUSY_LABELS.revokingGrant,
      }}
      cancelLabel={ORG_MANAGER_LABELS.cancel}
      describedBy={messageId}
      layer="raised"
      onCancel={onCancel}
      onSubmit={onConfirm}
      submitLabel={ORG_MANAGER_LABELS.revoke}
      submitVariant="danger"
      title={ORG_MANAGER_LABELS.revokeGrantConfirmationTitle}
    >
      <MiniAppStatus id={messageId} tone="error">
        {ORG_MANAGER_LABELS.revokeGrantConfirmationMessage}
      </MiniAppStatus>
      <MiniAppInfoTable>
        <tbody>
          <MiniAppInfoRow
            label={ORG_MANAGER_LABELS.principal}
            title={grant.subjectId}
          >
            {getGrantPrincipalLabel(grant)}
          </MiniAppInfoRow>
          <MiniAppInfoRow
            label={ORG_MANAGER_LABELS.container}
            title={getContainerDisplayTitle(grant)}
          >
            {getContainerDisplayLabel(grant)}
          </MiniAppInfoRow>
          <MiniAppInfoRow label={ORG_MANAGER_LABELS.access}>
            {getAccessLabel(grant.accessLevel)}
          </MiniAppInfoRow>
        </tbody>
      </MiniAppInfoTable>
    </MiniAppFormDialog>
  );
}
