import { useWindowTitleBarAction } from "@tearleads/windowing";
import { useMemo } from "react";
import {
  CheckIcon,
  ClipboardIcon,
} from "../../../components/icons/themedIcons";
import { useClipboardCopy } from "../../../components/mini-app/controls/MiniAppButton";

const COPY_REPORT_LABEL = "Copy report for support";
const COPY_REPORT_ICON = <ClipboardIcon aria-hidden size={18} />;
const COPIED_ICON = <CheckIcon aria-hidden size={18} />;

/** Registers the full support report in the shared window/routed toolbar. */
export function useSystemMonitorCopyReportAction(
  buildReport: () => string,
): void {
  const { copied, copy } = useClipboardCopy({ reportsFailure: false });

  const action = useMemo(
    () => ({
      icon: copied ? COPIED_ICON : COPY_REPORT_ICON,
      id: "system-monitor-copy-report",
      label: COPY_REPORT_LABEL,
      onClick: () => copy(buildReport()),
      priority: 100,
    }),
    [buildReport, copied, copy],
  );

  useWindowTitleBarAction(action);
}
