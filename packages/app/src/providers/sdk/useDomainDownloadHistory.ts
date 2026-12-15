import type {
  DomainDownloadHistorySnapshot,
  DomainScope,
} from "@tearleads/client-sdk";
import { useCallback } from "react";
import {
  getAppDomainDownloadHistorySnapshot,
  subscribeToAppDomainDownloadHistory,
} from "./domainDownloadHistory";
import { useTearleadsExternalValue } from "./useTearleadsSubscription";

/** The downloads recorded finishing in this scope, newest first. */
export function useDomainDownloadHistory(
  domainScope: DomainScope,
): DomainDownloadHistorySnapshot {
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeToAppDomainDownloadHistory(domainScope, listener),
    [domainScope],
  );
  const getSnapshot = useCallback(
    () => getAppDomainDownloadHistorySnapshot(domainScope),
    [domainScope],
  );
  return useTearleadsExternalValue(subscribe, getSnapshot);
}
