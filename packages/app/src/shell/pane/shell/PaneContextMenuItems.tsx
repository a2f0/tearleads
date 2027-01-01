import {
  LauncherMenuItem,
  MenuItem,
  type MenuPosition,
  useOptionalStartMenuPreferences,
} from "@tearleads/windowing";
import {
  KeyIcon,
  LockIcon,
  LockOpenIcon,
} from "../../../components/icons/themedIcons";
import { useAccountBootstrapProgress } from "../../../identity/onboarding/useAccountBootstrapProgress";
import { MINI_APP_MENU_ITEMS } from "../../../mini-apps/catalog";
import { useVisibleMiniAppItems } from "../../../mini-apps/shared/launcher/useVisibleMiniAppItems";
import { useAppNavigationState } from "../../../navigation/AppNavigationProvider";
import { useAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { AppScreensaverMenuItem } from "../../layout/AppScreensaverHost";

import { usePaneLockMenuAction } from "./usePaneLockMenuAction";
import { usePaneWindowMenuActions } from "./usePaneWindowMenuActions";

interface PaneContextMenuItemsProps {
  surface: "desktop" | "start";
  generating: boolean;
  identityTransitionInFlight: boolean;
  hasSigningKeyPair: boolean;
  paneLocked: boolean;
  position: MenuPosition;
  onClose: () => void;
  onGenerateKeyPair: () => Promise<void>;
}

export function PaneContextMenuItems({
  surface,
  generating,
  identityTransitionInFlight,
  hasSigningKeyPair,
  paneLocked,
  position,
  onClose,
  onGenerateKeyPair,
}: PaneContextMenuItemsProps) {
  const { openMiniApp, openUnlockWindow } = usePaneWindowMenuActions({
    onClose,
    position,
  });
  const { canLockPane, lockPane } = usePaneLockMenuAction(onClose);
  const preferences = useOptionalStartMenuPreferences();
  const visibleMenuItems = useVisibleMiniAppItems(MINI_APP_MENU_ITEMS);
  const { definition } = useAppNavigationState();
  const progress = useAccountBootstrapProgress();
  const provisioning =
    useAppHostConfig().profile.features.autoGenerateIdentity &&
    progress !== null;
  const settings = definition.apps["display-properties"];

  const AppItem = surface === "start" ? LauncherMenuItem : MenuItem;
  const needsIdentity = !hasSigningKeyPair && !paneLocked;

  return (
    <>
      {needsIdentity && !provisioning && (
        <MenuItem
          disabled={generating || identityTransitionInFlight}
          icon={KeyIcon}
          label={generating ? "Generating..." : "Generate Key Pair"}
          onClick={onGenerateKeyPair}
        />
      )}
      {paneLocked && (
        <MenuItem
          icon={LockOpenIcon}
          label="Unlock Database"
          onClick={openUnlockWindow}
        />
      )}
      {!needsIdentity && canLockPane && (
        <MenuItem icon={LockIcon} label="Lock" onClick={lockPane} />
      )}
      {visibleMenuItems
        .filter(
          ({ appId }) =>
            surface !== "start" || (preferences?.isVisible(appId) ?? true),
        )
        .filter(
          ({ appId }) =>
            !needsIdentity ||
            appId === "system-monitor" ||
            (provisioning && appId === "identity-manager"),
        )
        .map(({ appId }) => {
          const app = definition.apps[appId];
          return app ? (
            <AppItem
              key={appId}
              icon={app.icon}
              label={app.iconLabel ?? app.title}
              onClick={() => openMiniApp(appId)}
            />
          ) : null;
        })}
      {settings && (
        <AppItem
          icon={settings.icon}
          label={settings.iconLabel ?? settings.title}
          onClick={() => openMiniApp("display-properties")}
        />
      )}
      {surface === "desktop" && <AppScreensaverMenuItem onClose={onClose} />}
    </>
  );
}
