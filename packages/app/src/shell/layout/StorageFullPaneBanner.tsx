import { useState } from "react";
import {
  MiniAppButton,
  MiniAppNoticeBanner,
} from "../../components/mini-app/MiniAppLayout";
import { useAppNavigationActions } from "../../navigation/AppNavigationProvider";
import { useStorageFullAlert } from "../../providers/logging/LogProvider";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { useEngineStorageFullLaneKeys } from "../../providers/sdk/useDomainSyncSnapshot";
import {
  STORAGE_FULL_RECOVERY_DESCRIPTION,
  STORAGE_FULL_RECOVERY_TITLE,
} from "../../utils/storageFullRecovery";
import "./SecurityIncidentPaneBanner.css";

const NOTHING_DISMISSED: ReadonlySet<string> = new Set();

/**
 * Pure presentation + dismissal state for the pane-docked storage-full
 * recovery banner. Dismissing clears the current log alert and every currently
 * failing background sync lane for `userId`; recovered lanes are pruned from
 * the dismissed set so a partial recovery never re-raises the banner, while
 * any newly failing lane, re-occurrence after recovery, foreground write
 * failure, or account switch surfaces it again.
 */
export function StorageFullPaneBannerView({
  hidden = false,
  logVisible,
  onDismissLog,
  onOpenStorage,
  syncStorageFullLaneKeys,
  userId,
}: {
  readonly hidden?: boolean;
  readonly logVisible: boolean;
  readonly onDismissLog: () => void;
  readonly onOpenStorage: () => void;
  readonly syncStorageFullLaneKeys: ReadonlyArray<string>;
  readonly userId: string | null;
}) {
  const [last, setLast] = useState({
    keys: NOTHING_DISMISSED,
    userId,
  });

  if (last.userId !== userId) {
    setLast({ keys: NOTHING_DISMISSED, userId });
  }
  const dismissed = last.userId === userId ? last.keys : NOTHING_DISMISSED;
  const activeKeys = new Set(syncStorageFullLaneKeys);
  const pruned = new Set([...dismissed].filter((key) => activeKeys.has(key)));
  if (last.userId === userId && pruned.size !== dismissed.size) {
    setLast({ keys: pruned, userId });
  }

  const undismissedSyncKeys = syncStorageFullLaneKeys.filter(
    (key) => !pruned.has(key),
  );
  if (!logVisible && undismissedSyncKeys.length === 0) return null;

  const handleDismiss = () => {
    onDismissLog();
    if (undismissedSyncKeys.length > 0) {
      setLast({
        keys: new Set([...pruned, ...undismissedSyncKeys]),
        userId,
      });
    }
  };

  return (
    <div className="security-incident-pane-banner" hidden={hidden}>
      <MiniAppNoticeBanner
        actions={
          <MiniAppButton
            onClick={() => {
              handleDismiss();
              onOpenStorage();
            }}
          >
            Open Storage
          </MiniAppButton>
        }
        description={STORAGE_FULL_RECOVERY_DESCRIPTION}
        onDismiss={handleDismiss}
        title={STORAGE_FULL_RECOVERY_TITLE}
        tone="error"
      />
    </div>
  );
}

/**
 * Docked above the taskbar in both shells whenever a foreground write or a
 * background sync lane hits `SQLITE_FULL`, `ENOSPC`, or `QuotaExceededError`.
 */
export function StorageFullPaneBanner({
  hidden = false,
}: {
  readonly hidden?: boolean;
}) {
  const logAlert = useStorageFullAlert();
  const syncStorageFullLaneKeys = useEngineStorageFullLaneKeys();
  const { openMiniApp } = useAppNavigationActions();
  const { auth } = useTearleadsRuntime();
  const userId = auth.isAuthenticated ? (auth.userId ?? null) : null;

  return (
    <StorageFullPaneBannerView
      hidden={hidden}
      logVisible={logAlert.visible}
      onDismissLog={logAlert.dismiss}
      onOpenStorage={() =>
        openMiniApp({
          appId: "system-monitor",
          pathSegments: ["environment"],
        })
      }
      syncStorageFullLaneKeys={syncStorageFullLaneKeys}
      userId={userId}
    />
  );
}
