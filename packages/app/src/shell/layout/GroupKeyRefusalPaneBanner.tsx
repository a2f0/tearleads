import { useState } from "react";
import { MiniAppButton } from "../../components/mini-app/MiniAppLayout";
import { GroupKeyRefusalBanner } from "../../components/security-incidents/GroupKeyRefusalBanner";
import { useAppNavigationActions } from "../../navigation/AppNavigationProvider";
import type { GroupKeyRefusalNotice } from "../../stores/security-incidents/groupKeyRefusalNotices";
import { useGroupKeyRefusalNotices } from "../../stores/security-incidents/useGroupKeyRefusalNotices";
import "./SecurityIncidentPaneBanner.css";

const NOTHING_DISMISSED: ReadonlySet<string> = new Set();

/** The notices that the user has not dismissed since the app started. */
export function GroupKeyRefusalPaneBannerView({
  hidden = false,
  notices,
  onOpenSecurity,
}: {
  readonly hidden?: boolean;
  readonly notices: ReadonlyArray<GroupKeyRefusalNotice>;
  readonly onOpenSecurity: () => void;
}) {
  const [dismissed, setDismissed] = useState(NOTHING_DISMISSED);
  const shown = notices.filter(({ id }) => !dismissed.has(id));
  if (shown.length === 0) return null;
  const dismiss = () =>
    setDismissed(new Set([...dismissed, ...shown.map(({ id }) => id)]));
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
  return (
    <GroupKeyRefusalPaneBannerView
      hidden={hidden}
      notices={notices}
      onOpenSecurity={() =>
        openMiniApp({ appId: "system-monitor", pathSegments: ["security"] })
      }
    />
  );
}
