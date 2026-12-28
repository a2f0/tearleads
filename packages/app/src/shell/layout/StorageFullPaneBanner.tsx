import { useState } from "react";
import {
  MiniAppButton,
  MiniAppNoticeBanner,
} from "../../components/mini-app/MiniAppLayout";
import { useAppNavigationActions } from "../../navigation/AppNavigationProvider";
import { useStorageFullAlert } from "../../providers/logging/LogProvider";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { useEngineStorageFullLaneKey } from "../../providers/sdk/useDomainSyncSnapshot";
import {
  STORAGE_FULL_RECOVERY_DESCRIPTION,
  STORAGE_FULL_RECOVERY_TITLE,
} from "../../utils/storageFullRecovery";
import "./SecurityIncidentPaneBanner.css";

/**
 * Pure presentation + dismissal state for the pane-docked storage-full
 * recovery banner. Dismissing clears the current log alert and the current
 * background sync lane error signature for `userId`; any subsequent failure or
 * account switch surfaces it again.
 */
export function StorageFullPaneBannerView({
  hidden = false,
  logVisible,
  onDismissLog,
  onOpenStorage,
  syncStorageFullKey,
  userId,
}: {
  readonly hidden?: boolean;
  readonly logVisible: boolean;
  readonly onDismissLog: () => void;
  readonly onOpenStorage: () => void;
  readonly syncStorageFullKey: string | null;
  readonly userId: string | null;
}) {
  const [dismissedSync, setDismissedSync] = useState<{
    readonly key: string | null;
    readonly userId: string | null;
  }>({ key: null, userId });

  if (dismissedSync.userId !== userId) {
    setDismissedSync({ key: null, userId });
  }
  const activeDismissedKey =
    dismissedSync.userId === userId ? dismissedSync.key : null;
  if (
    dismissedSync.userId === userId &&
    syncStorageFullKey === null &&
    activeDismissedKey !== null
  ) {
    setDismissedSync({ key: null, userId });
  }

  const syncVisible =
    syncStorageFullKey !== null && activeDismissedKey !== syncStorageFullKey;
  if (!logVisible && !syncVisible) return null;

  const handleDismiss = () => {
    onDismissLog();
    if (syncStorageFullKey !== null) {
      setDismissedSync({ key: syncStorageFullKey, userId });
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
  const syncStorageFullKey = useEngineStorageFullLaneKey();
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
      syncStorageFullKey={syncStorageFullKey}
      userId={userId}
    />
  );
}
