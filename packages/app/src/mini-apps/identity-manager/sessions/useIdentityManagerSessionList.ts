import type { EngineClient, UserSession } from "@tearleads/client-sdk";
import { listEngineSessions } from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useRef, useState } from "react";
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

/** The session the route names, once the list it is found in has loaded. */
export type OpenSession =
  | { readonly status: "closed" }
  | { readonly status: "loading" }
  | { readonly session: UserSession; readonly status: "open" };

const CLOSED: OpenSession = { status: "closed" };
const LOADING: OpenSession = { status: "loading" };

function resolveOpenSession(input: {
  readonly canManageSessions: boolean;
  readonly sessionError: string | null;
  readonly sessionId: string | null;
  readonly sessions: ReadonlyArray<UserSession>;
}): OpenSession {
  const { canManageSessions, sessionError, sessionId, sessions } = input;
  if (sessionId === null || !canManageSessions) {
    return CLOSED;
  }
  const session = sessions.find((candidate) => candidate.id === sessionId);
  if (session) {
    return { session, status: "open" };
  }
  // A loaded list has at least the session that asked for it. One that failed
  // to load says so where the list would be.
  return sessions.length === 0 && sessionError === null ? LOADING : CLOSED;
}

/** Resolves the session the route names, and leaves one that has ended. */
export function useOpenSession(
  input: Parameters<typeof resolveOpenSession>[0] & {
    readonly closeSession: () => void;
  },
): OpenSession {
  const { canManageSessions, closeSession, sessionId, sessions } = input;
  const openSession = resolveOpenSession(input);
  const endedSessionId =
    canManageSessions && sessions.length > 0 && openSession.status === "closed"
      ? sessionId
      : null;

  useEffect(() => {
    if (endedSessionId !== null) {
      closeSession();
    }
  }, [closeSession, endedSessionId]);

  return openSession;
}
