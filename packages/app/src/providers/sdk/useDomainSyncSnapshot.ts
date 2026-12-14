import type {
  DomainScope,
  DomainSyncSnapshot,
  EngineWasmSyncStatus,
} from "@tearleads/client-sdk";
import {
  getDomainSyncCoordinatorSnapshot,
  subscribeToDomainSyncCoordinator,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useState } from "react";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useTearleadsExternalValue } from "./useTearleadsSubscription";

/**
 * Subscribes to the scope's sync coordinator. Lanes can register while a
 * provider renders (the SDK builds its runtimes in render-time memos), so a
 * snapshot can publish in the middle of another component's render. Telling
 * React then would update that view during the render, so the change is
 * handed over in a microtask, once per burst, and React reads the latest
 * snapshot.
 */
function useDomainSyncSubscription(
  domainScope: DomainScope,
): (listener: () => void) => () => void {
  return useCallback(
    (listener: () => void) => {
      let subscribed = true;
      let scheduled = false;
      const unsubscribe = subscribeToDomainSyncCoordinator(domainScope, () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (subscribed) listener();
        });
      });
      return () => {
        subscribed = false;
        unsubscribe();
      };
    },
    [domainScope],
  );
}

/** The scope's sync coordinator snapshot, on every lane change. */
export function useDomainSyncSnapshot(
  domainScope: DomainScope,
): DomainSyncSnapshot {
  const subscribe = useDomainSyncSubscription(domainScope);
  const getSnapshot = useCallback(
    () => getDomainSyncCoordinatorSnapshot(domainScope),
    [domainScope],
  );

  return useTearleadsExternalValue(subscribe, getSnapshot);
}

/**
 * Whether the scope's structural sync, which lists the container tree and
 * pulls each container's details, is still working: a structural lane is
 * running or requested and its last run did not fail (a run the watchdog
 * abandons records a failure too). A failing lane re-arms on a timer for the
 * rest of the session, so counting it would keep the tree from ever looking
 * settled; it counts again once a run completes. That includes the retry
 * after a single transient failure, which reads as settled until it
 * succeeds. Document lanes are left out: they bring content, not containers,
 * and they wait behind a structural lane that is backing off.
 */
export function hasActiveStructuralSync(snapshot: DomainSyncSnapshot): boolean {
  return snapshot.lanes.some(
    (lane) =>
      lane.phase === "structural" &&
      (lane.running || lane.requested) &&
      lane.lastError === null,
  );
}

function isEngineStructuralSyncActive(
  status: EngineWasmSyncStatus | null,
): boolean {
  if (status === null) return true;
  if (status.lifecycle !== "active" || !status.authenticated) return false;
  return (
    !status.credentialsInstalled ||
    !status.treeReady ||
    status.rootRefreshInProgress ||
    status.pendingHttpRequestId !== null ||
    status.pendingDocumentSyncs.length > 0
  );
}

/**
 * {@link hasActiveStructuralSync} for the scope's coordinator. A view that
 * only needs that re-renders when it flips, not on every lane's progress.
 */
export function useDomainStructuralSyncActive(
  domainScope: DomainScope,
): boolean {
  const engineClient = useIdentityEngineClient();
  const subscribe = useDomainSyncSubscription(domainScope);
  const getActive = useCallback(
    () =>
      hasActiveStructuralSync(getDomainSyncCoordinatorSnapshot(domainScope)),
    [domainScope],
  );
  const legacyActive = useTearleadsExternalValue(subscribe, getActive);
  const [engineActive, setEngineActive] = useState<boolean>(
    () => engineClient !== null,
  );

  useEffect(() => {
    if (!engineClient) {
      setEngineActive(false);
      return undefined;
    }
    let active = true;
    setEngineActive(true);
    const apply = (status: EngineWasmSyncStatus) => {
      if (!active) return;
      setEngineActive(isEngineStructuralSyncActive(status));
    };
    const unsubscribe = engineClient.onSyncStatus(apply);
    void engineClient
      .dispatch({ method: "syncStatus" })
      .then((res) => {
        if (res.kind === "syncStatus") apply(res.status);
      })
      .catch(() => {
        if (active) setEngineActive(false);
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [engineClient]);

  return engineClient ? engineActive : legacyActive;
}
