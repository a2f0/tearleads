import type { ReactNode } from "react";
import type { GroupKeyRefusalNotice } from "../../stores/security-incidents/groupKeyRefusalNotices";
import { MiniAppNoticeBanner } from "../mini-app/MiniAppLayout";

function describeNotice(notice: GroupKeyRefusalNotice): string {
  const group = notice.organization
    ? `“${notice.group}” in ${notice.organization}`
    : `“${notice.group}”`;
  const reason =
    notice.member === null
      ? "The change was refused"
      : `The keys of ${notice.member} could not be verified`;
  return `${reason}, so the group ${group} keeps its old key.`;
}

const CONSEQUENCE =
  "A removed device may still read what is shared with it. Tearleads tries again by itself.";

/**
 * Says which group's key was not renewed, and whose keys were the reason. With
 * several, the first one stands for all, and the Security tab shows the rest.
 */
export function GroupKeyRefusalBanner({
  actions,
  notices,
  onDismiss,
}: {
  readonly actions?: ReactNode;
  readonly notices: ReadonlyArray<GroupKeyRefusalNotice>;
  readonly onDismiss?: (() => void) | undefined;
}) {
  const [first, ...others] = notices;
  if (!first) return null;
  const more =
    others.length === 0
      ? ""
      : ` ${others.length} more ${others.length === 1 ? "notice" : "notices"} like this.`;
  return (
    <MiniAppNoticeBanner
      actions={actions}
      description={`${describeNotice(first)}${more} ${CONSEQUENCE}`}
      onDismiss={onDismiss}
      title={
        others.length === 0
          ? `The key of the group “${first.group}” was not renewed`
          : "The keys of some groups were not renewed"
      }
      tone="warning"
    />
  );
}
