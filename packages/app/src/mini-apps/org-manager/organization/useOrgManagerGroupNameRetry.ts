import type {
  EngineClient,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import { engineGroupNameRetryDelay } from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useRef } from "react";
import { createGroupNameRetry } from "../../../providers/sdk/groupNameRetryMachine";

/**
 * Calls `readAgain` once a sync may have brought what the names of `groups` were
 * missing. A recovered device, for example, lists the groups before it has found
 * the container that holds the key of their names.
 */
export function useOrgManagerGroupNameRetry(input: {
  readonly engineClient: EngineClient | null;
  readonly groups: OrganizationDirectoryAndGroups["groups"];
  readonly readAgain: () => void;
  readonly scopeKey: string;
}): void {
  const { engineClient, groups, scopeKey } = input;
  const readAgainRef = useRef(input.readAgain);
  readAgainRef.current = input.readAgain;
  const retryRef = useRef<ReturnType<typeof createGroupNameRetry> | null>(null);

  useEffect(() => {
    if (!engineClient || !scopeKey) return;
    const retry = createGroupNameRetry(() => {
      retry.send({ retry: true, type: "read-started" });
      readAgainRef.current();
    });
    retryRef.current = retry;
    const unsubscribe = engineClient.subscribe("explorer", () =>
      retry.send({ type: "sync-finished" }),
    );
    return () => {
      retryRef.current = null;
      unsubscribe();
      retry.stop();
    };
  }, [engineClient, scopeKey]);

  useEffect(() => {
    const retry = retryRef.current;
    if (!engineClient || !retry) return;
    retry.send({ retry: false, type: "read-started" });
    const delayMs = engineGroupNameRetryDelay(engineClient, groups);
    if (delayMs === null) return;
    retry.send({ retryAt: Date.now() + delayMs, type: "names-missed" });
  }, [engineClient, groups]);
}
