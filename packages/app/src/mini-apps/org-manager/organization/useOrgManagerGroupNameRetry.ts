import type {
  EngineClient,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import { engineGroupNameRetryDelay } from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useRef, useState } from "react";
import { subscribeEngineSliceUpdates } from "../../../providers/engine/useEngineSlice";
import {
  createGroupNameRetry,
  type GroupNameRetry,
} from "../../../providers/sdk/groupNameRetryMachine";

/**
 * Calls `readAgain` once a sync may have brought what the names of `groups` were
 * missing. A recovered device, for example, lists the groups before it has found
 * the container that holds the key of their names.
 */
export function useOrgManagerGroupNameRetry(input: {
  readonly engineClient: EngineClient | null;
  readonly groups: OrganizationDirectoryAndGroups["groups"];
  /** Holds `readAgain` back while it would cut off a more important read. */
  readonly paused: boolean;
  readonly readAgain: () => void;
  readonly scopeKey: string;
}): void {
  const { engineClient, groups, paused, scopeKey } = input;
  const inputRef = useRef(input);
  inputRef.current = input;
  const [retry, setRetry] = useState<GroupNameRetry | null>(null);

  useEffect(() => {
    if (!engineClient || !scopeKey) return;
    const created = createGroupNameRetry(
      () => {
        created.send({ retry: true, type: "read-started" });
        inputRef.current.readAgain();
      },
      () => inputRef.current.paused,
    );
    setRetry(created);
    const unsubscribe = subscribeEngineSliceUpdates(
      engineClient,
      "explorer",
      () => created.send({ type: "sync-finished" }),
    );
    return () => {
      setRetry(null);
      unsubscribe();
      created.stop();
    };
  }, [engineClient, scopeKey]);

  useEffect(() => {
    if (!engineClient || !retry) return;
    retry.send({ retry: false, type: "read-started" });
    const delayMs = engineGroupNameRetryDelay(engineClient, groups);
    if (delayMs === null) return;
    retry.send({ retryAt: Date.now() + delayMs, type: "names-missed" });
  }, [engineClient, groups, retry]);

  useEffect(() => {
    if (!paused) retry?.resume();
  }, [paused, retry]);
}
