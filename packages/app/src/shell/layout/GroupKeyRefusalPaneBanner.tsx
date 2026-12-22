import { useState } from "react";
import { MiniAppButton } from "../../components/mini-app/MiniAppLayout";
import { GroupKeyRefusalBanner } from "../../components/security-incidents/GroupKeyRefusalBanner";
import { useAppNavigationActions } from "../../navigation/AppNavigationProvider";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import type { GroupKeyRefusalNotice } from "../../stores/security-incidents/groupKeyRefusalNotices";
import { useGroupKeyRefusalNotices } from "../../stores/security-incidents/useGroupKeyRefusalNotices";
import "./SecurityIncidentPaneBanner.css";

const NOTHING_DISMISSED: ReadonlySet<string> = new Set();

/**
 * The notices that this user has not dismissed since they signed in. What one
 * user dismissed says nothing about the next one on this device.
 */
export function GroupKeyRefusalPaneBannerView({
  hidden = false,
  notices,
  onOpenSecurity,
  userId,
}: {
  readonly hidden?: boolean;
  readonly notices: ReadonlyArray<GroupKeyRefusalNotice>;
  readonly onOpenSecurity: () => void;
  readonly userId: string | null;
}) {
  const [last, setLast] = useState({ ids: NOTHING_DISMISSED, userId });
  if (last.userId !== userId) setLast({ ids: NOTHING_DISMISSED, userId });
  const dismissed = last.userId === userId ? last.ids : NOTHING_DISMISSED;
  const activeIds = new Set(notices.map(({ id }) => id));
  const pruned = new Set([...dismissed].filter((id) => activeIds.has(id)));
  if (last.userId === userId && pruned.size !== dismissed.size) {
    setLast({ ids: pruned, userId });
  }
  const shown = notices.filter(({ id }) => !pruned.has(id));
  if (shown.length === 0) return null;
  const dismiss = () =>
    setLast({
      ids: new Set([...pruned, ...shown.map(({ id }) => id)]),
      userId,
    });
  return (
    <div className="security-incident-pane-banner" hidden={hidden}>
      <GroupKeyRefusalBanner
        actions={
          <MiniAppButton
            onClick={() => {
              dismiss();
              onOpenSecurity();
            }}
          >
            Open Security
          </MiniAppButton>
        }
        notices={shown}
        onDismiss={dismiss}
        shownIn="pane"
      />
    </div>
  );
}

/**
 * Docked above the taskbar in both shells while a group of one of the user's
 * organizations keeps an old key. The Security tab shows it until the key is
 * renewed, also after the dismissal.
 */
export function GroupKeyRefusalPaneBanner({
  hidden = false,
}: {
  readonly hidden?: boolean;
}) {
  const notices = useGroupKeyRefusalNotices();
  const { openMiniApp } = useAppNavigationActions();
  const { auth } = useTearleadsRuntime();
  const userId = auth.isAuthenticated ? (auth.userId ?? null) : null;
  return (
    <GroupKeyRefusalPaneBannerView
      hidden={hidden}
      notices={notices}
      onOpenSecurity={() =>
        openMiniApp({ appId: "system-monitor", pathSegments: ["security"] })
      }
      userId={userId}
    />
  );
}
