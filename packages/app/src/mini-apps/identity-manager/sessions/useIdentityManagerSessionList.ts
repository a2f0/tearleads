import type { EngineClient, UserSession } from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { listEngineSessions } from "../../../providers/engine/engineAuthActions";
import type { useLog } from "../../../providers/logging/LogProvider";
import {
  type useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";

type LogContextValue = ReturnType<typeof useLog>;
type SdkClient = ReturnType<typeof useTearleads>;

async function fetchActiveSessions(
  engineClient: EngineClient | null,
  tearleads: SdkClient,
  apiBaseUrl: string | undefined,
): Promise<UserSession[]> {
  return engineClient
    ? listEngineSessions(engineClient, apiBaseUrl, tearleads)
    : tearleads.session.listSessions();
}

export function useIdentityManagerSessionList({
  apiBaseUrl,
  canManageSessions,
  engineClient,
  logError,
  tearleads,
}: {
  apiBaseUrl: string | undefined;
  canManageSessions: boolean;
  engineClient: EngineClient | null;
  logError: LogContextValue["logError"];
  tearleads: SdkClient;
}) {
  const scope = useTearleadsRuntime().state.domainScope;
  const [list, setList] = useState<{
    scope: typeof scope;
    rows: UserSession[];
  }>({ scope, rows: [] });
  const setSessions = useCallback(
    (rows: UserSession[]) => {
      if (tearleads.domainScope === scope) setList({ scope, rows });
    },
    [scope, tearleads],
  );
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const refreshSessions = useCallback(async () => {
    if (scope !== tearleads.domainScope) return;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    const current = () =>
      requestIdRef.current === requestId && scope === tearleads.domainScope;

    if (!canManageSessions) {
      setSessions([]);
      setSessionError(null);
      setLoadingSessions(false);
      return;
    }

    setLoadingSessions(true);
    setSessionError(null);
    try {
      const nextSessions = await fetchActiveSessions(
        engineClient,
        tearleads,
        apiBaseUrl,
      );
      if (current()) {
        setSessions(nextSessions);
      }
    } catch (error: unknown) {
      if (current()) {
        logError("Failed to load sessions", error);
        setSessionError("Could not load active sessions.");
      }
    } finally {
      if (current()) {
        setLoadingSessions(false);
      }
    }
  }, [
    apiBaseUrl,
    canManageSessions,
    engineClient,
    logError,
    scope,
    setSessions,
    tearleads,
  ]);

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  return {
    loadingSessions,
    refreshSessions,
    sessionError,
    sessions: list.scope === scope ? list.rows : [],
    setSessionError,
    setSessions,
  };
}
