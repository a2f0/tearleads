import type {
  DomainDownloadHistorySnapshot,
  DomainScope,
} from "@tearleads/client-sdk";
import { useEffect, useRef } from "react";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import {
  EMPTY_DOWNLOAD_HISTORY_SNAPSHOT,
  getOrCreateEngineDownloadHistoryStore,
} from "./domainDownloadHistory";
import { useTearleadsExternalValue } from "./useTearleadsSubscription";

const NOOP_SUBSCRIBE = () => () => undefined;
const GET_EMPTY_SNAPSHOT = () => EMPTY_DOWNLOAD_HISTORY_SNAPSHOT;

/** The downloads the active engine recorded finishing, newest first. */
export function useDomainDownloadHistory(
  domainScope: DomainScope,
  options?: { readonly enabled?: boolean | undefined },
): DomainDownloadHistorySnapshot {
  const engineClient = useIdentityEngineClient();
  const enabled = options?.enabled ?? true;
  const store =
    enabled && engineClient
      ? getOrCreateEngineDownloadHistoryStore(engineClient)
      : null;
  const previousScopeRef = useRef(domainScope);

  useEffect(() => {
    if (previousScopeRef.current === domainScope) return;
    previousScopeRef.current = domainScope;
    store?.refresh();
  }, [domainScope, store]);

  return useTearleadsExternalValue(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? store.getSnapshot : GET_EMPTY_SNAPSHOT,
  );
}
