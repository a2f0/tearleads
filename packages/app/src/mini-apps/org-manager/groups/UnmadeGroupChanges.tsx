import { MiniAppNoticeBanner } from "../../../components/mini-app/MiniAppLayout";
import { useLog } from "../../../providers/logging/LogProvider";
import { useUnmadeGroupChanges } from "../../../stores/org-manager/useUnmadeGroupChanges";
import { ORG_MANAGER_LABELS } from "../labels";

/**
 * Says which changes of the groups were not made, where the user made them. Somebody who
 * was to be removed may still have access.
 */
export function UnmadeGroupChanges(props: { readonly organizationId: string }) {
  const { changes, dismiss } = useUnmadeGroupChanges(props.organizationId);
  const { logError } = useLog();
  if (changes.length === 0) return null;
  return (
    <section aria-label={ORG_MANAGER_LABELS.unmadeGroupChangesHeading}>
      {changes.map((change) => (
        <MiniAppNoticeBanner
          description={change.message}
          key={change.id}
          onDismiss={() => {
            dismiss(change.id).catch((error: unknown) => {
              logError("Failed to dismiss a notice", error);
            });
          }}
          title={ORG_MANAGER_LABELS.unmadeGroupChange}
          tone="warning"
        />
      ))}
    </section>
  );
}
