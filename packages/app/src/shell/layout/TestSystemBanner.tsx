import { WarningIcon } from "../../components/icons/themedIcons";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import "./TestSystemBanner.css";

export const TEST_SYSTEM_WARNING = "Test system. You will lose data.";

/**
 * Standing pre-GA deployment notice docked directly above the taskbar. Both
 * shells mount it — the windowed pane footer and the routed bottom bar — so
 * every opted-in deployment (staging, demo, and non-production builds) carries
 * the same warning while production store, web, and desktop releases omit it.
 *
 * Static chrome rather than a dismissable alert: it states a condition of the
 * deployment that holds for the whole session, so it is not announced and
 * cannot be closed. The routed shell hides it with the taskbar while the
 * software keyboard is up.
 */
export function TestSystemBanner({
  hidden = false,
  visible,
}: {
  hidden?: boolean;
  visible?: boolean;
}) {
  const hostConfig = useOptionalAppHostConfig();
  const showWarning = visible ?? hostConfig?.showTestSystemWarning ?? false;
  if (!showWarning) {
    return null;
  }

  return (
    <div className="test-system-banner" hidden={hidden}>
      <WarningIcon
        aria-hidden="true"
        className="test-system-banner-icon"
        weight="fill"
      />
      <span>{TEST_SYSTEM_WARNING}</span>
    </div>
  );
}
