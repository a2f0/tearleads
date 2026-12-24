import { useState } from "react";
import {
  MiniAppNoticeBanner,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import { useUnmadeGroupChanges } from "../../../stores/org-manager/useUnmadeGroupChanges";
import { ORG_MANAGER_LABELS } from "../labels";

/**
 * Says which changes of the groups were not made, where the user made them. Somebody who
 * was to be removed may still have access.
 */
export function UnmadeGroupChanges(props: { readonly organizationId: string }) {
  const { changes, dismiss } = useUnmadeGroupChanges(props.organizationId);
  const [error, setError] = useState<string | null>(null);
  if (changes.length === 0) return null;
  const dismissChange = async (noticeId: string) => {
    setError(null);
    try {
      await dismiss(noticeId);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : ORG_MANAGER_LABELS.unmadeGroupChangeKept,
      );
    }
  };
  return (
    <section aria-label={ORG_MANAGER_LABELS.unmadeGroupChangesHeading}>
      {changes.map((change) => (
        <MiniAppNoticeBanner
          description={change.message}
          dismissLabel={`Dismiss: ${change.message}`}
          key={change.id}
          onDismiss={() => void dismissChange(change.id)}
          title={ORG_MANAGER_LABELS.unmadeGroupChange}
          tone="warning"
        />
      ))}
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
    </section>
  );
}
