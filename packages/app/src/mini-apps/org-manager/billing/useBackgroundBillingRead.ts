import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useScopedOrganizationLoad } from "./useScopedOrganizationLoad";

/**
 * Reads billing details nobody asked for by hand, from the identity's engine
 * once it runs and from the SDK before that. A failed read shows `failed`. It
 * is logged only while online: offline, the failure is expected, not a defect
 * worth a diagnostics event.
 */
export function useBackgroundBillingRead<Value>({
  failed,
  failureMessage,
  read,
  ...scope
}: Omit<
  Parameters<typeof useScopedOrganizationLoad<Value>>[0],
  "load" | "source"
> & {
  readonly failed: Value;
  readonly failureMessage: string;
  readonly read: (
    tearleads: Tearleads,
    engineClient: EngineClient | null,
  ) => Promise<Value>;
}): Value | null {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const { logError } = useLog();
  return useScopedOrganizationLoad<Value>({
    ...scope,
    load: async () => {
      try {
        return await read(tearleads, engineClient);
      } catch (readError) {
        if (tearleads.network.online) {
          logError(failureMessage, readError);
        }
        return failed;
      }
    },
    source: engineClient ?? tearleads,
  });
}
