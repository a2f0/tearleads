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
  const [failure, setFailure] = useState<{
    readonly noticeId: string;
    readonly reason: string;
  } | null>(null);
  if (changes.length === 0) return null;
  // The notice may be gone since, or belong to an organization that is no longer open.
  const isFailureShown = changes.some(({ id }) => id === failure?.noticeId);
  const dismissChange = async (noticeId: string) => {
    setFailure(null);
    try {
      await dismiss(noticeId);
    } catch (cause) {
      const reason =
        cause instanceof Error
          ? cause.message
          : ORG_MANAGER_LABELS.unmadeGroupChangeKept;
      setFailure({ noticeId, reason });
    }
  };
  return (
    <section aria-label={ORG_MANAGER_LABELS.unmadeGroupChangesHeading}>
      {changes.map((change) => (
        <MiniAppNoticeBanner
          description={change.message}
          dismissLabel={ORG_MANAGER_LABELS.unmadeGroupChangeDismiss(
            change.message,
          )}
          key={change.id}
          onDismiss={() => void dismissChange(change.id)}
          title={ORG_MANAGER_LABELS.unmadeGroupChange}
          tone="warning"
        />
      ))}
      {isFailureShown && (
        <MiniAppStatus tone="error">{failure?.reason}</MiniAppStatus>
      )}
    </section>
  );
}
