import {
  listEngineOrgSyncPauses,
  subscribeEngineOrgSyncPauses,
} from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useRef, useState } from "react";
import { useOptionalEngineSlice } from "../engine/useEngineSlice";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useTearleads, useTearleadsRuntime } from "./TearleadsProvider";

const EMPTY_IDS: ReadonlySet<string> = new Set();

/**
 * The organizations whose sync is paused on this device. Read from local
 * storage, so it works offline, and kept current as pauses change.
 */
export function usePausedOrganizationIds(): ReadonlySet<string> {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const orgSlice = useOptionalEngineSlice("org-manager");
  const orgSliceRevision = orgSlice?.revision ?? 0;
  const scopeKey = useTearleadsRuntime().state.domainScope;
  const [pausedOrganizationIds, setPausedOrganizationIds] =
    useState<ReadonlySet<string>>(EMPTY_IDS);
  const lastScopeRef = useRef({ engineClient, scopeKey });

  useEffect(() => {
    void orgSliceRevision;
    let active = true;
    let loadSeq = 0;
    const scopeChanged =
      lastScopeRef.current.engineClient !== engineClient ||
      lastScopeRef.current.scopeKey !== scopeKey;
    if (scopeChanged) {
      lastScopeRef.current = { engineClient, scopeKey };
      setPausedOrganizationIds(EMPTY_IDS);
    }
    if (engineClient) {
      const reloadEngine = () => {
        const seq = ++loadSeq;
        void listEngineOrgSyncPauses(engineClient).then(
          (ids) => {
            if (active && seq === loadSeq) {
              setPausedOrganizationIds(ids);
            }
          },
          () => undefined,
        );
      };
      const unsubscribe = subscribeEngineOrgSyncPauses(
        engineClient,
        reloadEngine,
      );
      reloadEngine();
      return () => {
        active = false;
        unsubscribe();
      };
    }

    const membershipConduit = tearleads.organizations.memberships;
    const reload = () => {
      const seq = ++loadSeq;
      void membershipConduit.loadPausedOrganizationIds().then(
        (ids) => {
          if (active && seq === loadSeq) {
            setPausedOrganizationIds(new Set(ids));
          }
        },
        // A read that fails, such as while the database closes, keeps the
        // last set; the next change to the pauses reads it again.
        () => undefined,
      );
    };
    const unsubscribe = membershipConduit.subscribeToSyncPauses(reload);
    reload();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [engineClient, orgSliceRevision, scopeKey, tearleads]);

  return pausedOrganizationIds;
}
