import { useCallback } from "react";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useSystemStatusSnapshot } from "../../../shell/pane/status/useSystemStatusSnapshot";
import { useSecurityIncidents } from "../../../stores/security-incidents/SecurityIncidentsProvider";
import { useSystemEnvironment } from "../environment/useSystemEnvironment";
import { useSystemMonitorFeatureFlagRows } from "../feature-flags/useSystemMonitorFeatureFlagRows";
import { useSystemMonitorLogEntries } from "../log/useSystemMonitorLogEntries";
import { formatSystemMonitorReport } from "./systemMonitorReport";
import { useSystemMonitorQueueMetadata } from "./useSystemMonitorQueueMetadata";

/**
 * Builds the support report covering every System Monitor tab.
 *
 * Every tab's data is read here, in the monitor's root, rather than in the tabs
 * themselves: the toolbar copy action must capture all of them no matter which
 * one is mounted. Most of these are free context reads; the
 * write-queue/sync-lane metadata is the exception — it keeps the shared
 * write-queue store watched while the monitor is open (see `useSystemMonitorQueueMetadata`)
 * so the report can capture it synchronously on click.
 *
 * Returns a builder rather than the report string, so the (potentially large)
 * log serialization runs on click instead of on every render — and so the
 * capture timestamp is the moment the user pressed copy.
 */
export function useSystemMonitorReport({
  includeFeatureFlags,
}: {
  includeFeatureFlags: boolean;
}): () => string {
  const environment = useSystemEnvironment();
  const { apiRequests } = useTearleads();
  const { signingFingerprint } = useIdentity();
  const status = useSystemStatusSnapshot();
  const logEntries = useSystemMonitorLogEntries();
  const featureFlags = useSystemMonitorFeatureFlagRows();
  const { recovery, syncLanes, writeQueue } = useSystemMonitorQueueMetadata();
  const securityIncidents = useSecurityIncidents();

  return useCallback(
    () =>
      formatSystemMonitorReport({
        apiRequests: apiRequests.getSnapshot(signingFingerprint),
        capturedAt: new Date().toISOString(),
        environment,
        // Omitted outside developer mode, matching the tab the user can see.
        featureFlags: includeFeatureFlags ? featureFlags : undefined,
        logEntries,
        recovery,
        securityIncidents,
        status,
        syncLanes,
        writeQueue,
      }),
    [
      apiRequests,
      environment,
      featureFlags,
      includeFeatureFlags,
      logEntries,
      recovery,
      securityIncidents,
      signingFingerprint,
      status,
      syncLanes,
      writeQueue,
    ],
  );
}
