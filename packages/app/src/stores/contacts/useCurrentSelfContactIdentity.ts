import { useMemo } from "react";
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../providers/sdk/TearleadsProvider";
import { useDeviceFirstContainerContents } from "../device-first/DeviceFirstProvider";
import { useDocumentsAuthorityGeneration } from "../documents/useDocumentsAuthorityGeneration";
import { createSelfContactIdentitySource } from "./createSelfContactIdentitySource";
import type { SelfContactIdentityView } from "./currentSelfContactIdentityState";
import { useSelfContactIdentitySource } from "./useSelfContactIdentitySource";

export function useCurrentSelfContactIdentity(): SelfContactIdentityView {
  const sdk = useTearleads();
  const engineHost = useOptionalEngineHost();
  const engineClient = useIdentityEngineClient();
  const { view } = useDeviceFirstContainerContents();
  const authority = useDocumentsAuthorityGeneration();
  const engineRequestId =
    engineHost && engineHost.state.status === "ready"
      ? engineHost.state.requestId
      : null;
  // Every source input (database, engine generation, signing fingerprint) is
  // authority-scoped, so ordinary runtime notifications keep the source and
  // its ready view, while any engine close/reopen (even A -> B -> A) retires it.
  const source = useMemo(() => {
    const isEngineCurrent =
      engineHost && engineClient && engineRequestId !== null
        ? () => {
            const current = engineHost.getHostSnapshot().engineState;
            return (
              current.status === "ready" &&
              current.client === engineClient &&
              current.requestId === engineRequestId
            );
          }
        : undefined;
    return createSelfContactIdentitySource(
      sdk,
      view,
      authority,
      engineClient,
      isEngineCurrent,
    );
  }, [authority, engineClient, engineHost, engineRequestId, sdk, view]);
  return useSelfContactIdentitySource(source);
}
