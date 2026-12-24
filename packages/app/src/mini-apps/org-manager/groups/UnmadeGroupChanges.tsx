import { Fragment, useState } from "react";
import {
  MiniAppNoticeBanner,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import { useUnmadeGroupChanges } from "../../../stores/org-manager/useUnmadeGroupChanges";
import { GROUP_LABELS } from "./groupLabels";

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
  const dismissChange = async (noticeId: string) => {
    setFailure(null);
    try {
      await dismiss(noticeId);
    } catch (cause) {
      const reason =
        cause instanceof Error ? cause.message : GROUP_LABELS.unmadeChangeKept;
      setFailure({ noticeId, reason });
    }
  };
  return (
    <section aria-label={GROUP_LABELS.unmadeChangesHeading}>
      {changes.map((change) => (
        <Fragment key={change.id}>
          <MiniAppNoticeBanner
            description={change.message}
            dismissLabel={GROUP_LABELS.unmadeChangeDismiss(change.message)}
            onDismiss={() => void dismissChange(change.id)}
            title={GROUP_LABELS.unmadeChange}
            tone="warning"
          />
          {failure?.noticeId === change.id && (
            <MiniAppStatus tone="error">{failure.reason}</MiniAppStatus>
          )}
        </Fragment>
      ))}
    </section>
  );
}
