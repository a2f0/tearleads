import type { EngineClient } from "@tearleads/client-sdk";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useScopedOrganizationLoad } from "./useScopedOrganizationLoad";

/**
 * Reads billing details nobody asked for by hand, once the identity has an
 * engine, and again when it gets another. A failed read shows `failed`. It is logged only while
 * online: offline, the failure is expected, not a defect worth a diagnostics
 * event.
 */
export function useBackgroundBillingRead<Value>({
  enabled,
  failed,
  failureMessage,
  read,
  whenDisabled,
  ...scope
}: Omit<
  Parameters<typeof useScopedOrganizationLoad<Value>>[0],
  "load" | "source"
> & {
  readonly failed: Value;
  readonly failureMessage: string;
  readonly read: (engineClient: EngineClient) => Promise<Value>;
}): Value | null {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const { logError } = useLog();
  return useScopedOrganizationLoad<Value>({
    ...scope,
    enabled: enabled && engineClient !== null,
    load: async () => {
      if (!engineClient) return failed;
      try {
        return await read(engineClient);
      } catch (readError) {
        if (tearleads.network.online) {
          logError(failureMessage, readError);
        }
        return failed;
      }
    },
    source: engineClient,
    // A read that waits for an engine is still to come, not turned off.
    whenDisabled: enabled ? undefined : whenDisabled,
  });
}
