import { afterEach, expect, test } from "bun:test";
import type { OrganizationPolicyHistory } from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useState } from "react";
import { useOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import {
  groupChange,
  organizationEntry,
  organizationHistory,
} from "../policy-history/policyHistory.testFixtures";
import { useOrgManagerPolicyHistoryRefresher } from "./useOrgManagerPolicyHistoryRefresher";

afterEach(cleanup);

const ORG_ID = "org-a";

function completeHistory(...versions: number[]): OrganizationPolicyHistory {
  return {
    ...organizationHistory(
      ...versions.map((version) => organizationEntry(version)),
    ),
    isComplete: true,
  };
}

function pendingHistory(version: number): OrganizationPolicyHistory {
  return {
    ...organizationHistory(
      organizationEntry(version, {
        groupChanges: [
          groupChange({
            changes: null,
            grantChanges: null,
            groupDetailsStatus: "pending",
          }),
        ],
      }),
    ),
    isComplete: false,
  };
}

function workflowError(
  message: string,
  errorCode: string | null,
  status: number | null,
): Error {
  return Object.assign(new Error(message), {
    errorCode,
    name: "EngineRemoteWorkflowError",
    status,
  });
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function renderPolicyHistoryRefresher(input: {
  readonly loadLocalDirectoryAndGroups?: () => Promise<unknown | null>;
  readonly loadLocalPolicyHistory: () => Promise<OrganizationPolicyHistory | null>;
  readonly loadPolicyHistory: () => Promise<OrganizationPolicyHistory | null>;
  readonly online?: boolean;
  readonly scopeKey?: string;
}) {
  let settledCount = 0;
  let lastError: string | null = null;

  const view = renderHook(
    ({ online, scopeKey }) => {
      const [history, setHistory] = useState<OrganizationPolicyHistory | null>(
        null,
      );
      const beginRequest = useOrgManagerRequestGuard(scopeKey);
      const refresher = useOrgManagerPolicyHistoryRefresher({
        appData: {
          auth: { isAuthenticated: true, organizationId: ORG_ID },
          state: { online },
        } as unknown as Parameters<
          typeof useOrgManagerPolicyHistoryRefresher
        >[0]["appData"],
        beginRequest,
        canLoadAuthenticatedOrgData: true,
        markOrganizationPolicyHistorySettled: () => {
          settledCount += 1;
        },
        orgManagerActions: {
          ...(input.loadLocalDirectoryAndGroups
            ? { loadLocalDirectoryAndGroups: input.loadLocalDirectoryAndGroups }
            : {}),
          loadLocalPolicyHistory: input.loadLocalPolicyHistory,
          loadPolicyHistory: input.loadPolicyHistory,
        } as unknown as Parameters<
          typeof useOrgManagerPolicyHistoryRefresher
        >[0]["orgManagerActions"],
        scopeKey,
        setError: (next) => {
          lastError = typeof next === "function" ? next(lastError) : next;
        },
        setLoading: () => undefined,
        setOrganizationPolicyHistory: setHistory,
      });
      return { history, setHistory, ...refresher };
    },
    {
      initialProps: {
        online: input.online ?? true,
        scopeKey: input.scopeKey ?? `${ORG_ID}:user-a:db-1`,
      },
    },
  );

  return {
    getError: () => lastError,
    getSettledCount: () => settledCount,
    setErrorMessage: (next: string | null) => {
      lastError = next;
    },
    view,
  };
}

test("paints local verified snapshot offline with zero remote load calls", async () => {
  let remoteCalls = 0;
  const localPage = completeHistory(2, 1);
  const { getSettledCount, view } = renderPolicyHistoryRefresher({
    loadLocalPolicyHistory: async () => localPage,
    loadPolicyHistory: async () => {
      remoteCalls += 1;
      return null;
    },
    online: false,
  });

  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory();
  });

  expect(remoteCalls).toBe(0);
  expect(view.result.current.history).toEqual(localPage);
  expect(getSettledCount()).toBeGreaterThanOrEqual(1);
});

test("paints local snapshot first, accepts non-cancelling progressive repaints, then applies remote result", async () => {
  const initialLocal: OrganizationPolicyHistory = {
    ...organizationHistory(organizationEntry(2, { groupChanges: null })),
    isComplete: false,
  };
  const progressiveLocal = pendingHistory(2);
  const finalRemote: OrganizationPolicyHistory = {
    ...organizationHistory(
      organizationEntry(2, {
        groupChanges: [groupChange({ groupDetailsStatus: "ready" })],
      }),
    ),
    isComplete: true,
  };

  let currentLocal: OrganizationPolicyHistory | null = initialLocal;
  const remoteDeferred = createDeferred<OrganizationPolicyHistory | null>();
  const { view } = renderPolicyHistoryRefresher({
    loadLocalPolicyHistory: async () => currentLocal,
    loadPolicyHistory: () => remoteDeferred.promise,
    online: true,
  });

  let refreshPromise!: Promise<void>;
  await act(async () => {
    refreshPromise = view.result.current.refreshOrganizationPolicyHistory();
    await Promise.resolve();
  });

  expect(view.result.current.history).toEqual(initialLocal);

  // Progressive local repaint arrives while foreground catch-up is in flight:
  // it must update the table without cancelling the in-flight remote request.
  currentLocal = progressiveLocal;
  await act(async () => {
    await view.result.current.paintLocalOrganizationPolicyHistory();
  });
  expect(view.result.current.history).toEqual(progressiveLocal);

  await act(async () => {
    remoteDeferred.resolve(finalRemote);
    await refreshPromise;
  });
  expect(view.result.current.history).toEqual(finalRemote);
});

test("retains last-known-good local snapshot on transient null remote decline and clears when purged", async () => {
  const localPage = completeHistory(1);
  let retained: OrganizationPolicyHistory | null = localPage;
  const { view } = renderPolicyHistoryRefresher({
    loadLocalPolicyHistory: async () => retained,
    loadPolicyHistory: async () => null,
    online: true,
  });

  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory();
  });
  expect(view.result.current.history).toEqual(localPage);

  // Authoritative purge clears SQLite -> next null decline clears screen.
  retained = null;
  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory();
  });
  expect(view.result.current.history).toBeNull();
});

test("keeps verified local snapshot on transient remote rejection but clears on verification refusal", async () => {
  const localPage = completeHistory(2);
  let remoteError: Error = new Error("Workflow timed out");
  const { getError, view } = renderPolicyHistoryRefresher({
    loadLocalPolicyHistory: async () => localPage,
    loadPolicyHistory: async () => {
      throw remoteError;
    },
    online: true,
  });

  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory();
  });
  expect(view.result.current.history).toEqual(localPage);
  expect(getError()).toBe("Workflow timed out");

  // Cryptographic / keying verification refusal clears the view (fail-closed).
  remoteError = workflowError("False group policy", null, null);
  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory();
  });
  expect(view.result.current.history).toBeNull();
  expect(getError()).toBe("False group policy");
});

test("drops in-flight local paint when user scope changes within the same organization", async () => {
  const stalePage = completeHistory(2);
  const localDeferred = createDeferred<OrganizationPolicyHistory | null>();
  const { view } = renderPolicyHistoryRefresher({
    loadLocalPolicyHistory: () => localDeferred.promise,
    loadPolicyHistory: async () => null,
    scopeKey: `${ORG_ID}:user-a:db-1`,
  });

  let paintPromise!: Promise<void>;
  await act(async () => {
    paintPromise = view.result.current.paintLocalOrganizationPolicyHistory();
    await Promise.resolve();
  });

  // Switch user within the exact same organizationId and reset state (as
  // useOrgManagerScopeReset does).
  view.rerender({ online: true, scopeKey: `${ORG_ID}:user-b:db-2` });
  await act(async () => {
    view.result.current.setHistory(null);
    localDeferred.resolve(stalePage);
    await paintPromise;
  });

  expect(view.result.current.history).toBeNull();
});

test("supersedes an earlier in-flight local paint when the remote fallback settles first", async () => {
  const staleLocal = pendingHistory(1);
  const remoteFallback: OrganizationPolicyHistory = organizationHistory(
    organizationEntry(1, { groupChanges: null }),
  );
  let localCall = 0;
  const midReadLocal = createDeferred<OrganizationPolicyHistory | null>();
  const remoteDeferred = createDeferred<OrganizationPolicyHistory | null>();
  const { view } = renderPolicyHistoryRefresher({
    loadLocalPolicyHistory: () => {
      localCall += 1;
      return localCall === 1 ? Promise.resolve(null) : midReadLocal.promise;
    },
    loadPolicyHistory: () => remoteDeferred.promise,
    online: true,
  });

  let refreshPromise!: Promise<void>;
  let paintPromise!: Promise<void>;
  await act(async () => {
    refreshPromise = view.result.current.refreshOrganizationPolicyHistory();
    await Promise.resolve();
    paintPromise = view.result.current.paintLocalOrganizationPolicyHistory();
    await Promise.resolve();
  });

  // Remote fallback settles before the mid-read local paint IPC resolves.
  await act(async () => {
    remoteDeferred.resolve(remoteFallback);
    await refreshPromise;
    midReadLocal.resolve(staleLocal);
    await paintPromise;
  });

  expect(view.result.current.history).toEqual(remoteFallback);
  expect(view.result.current.hydrationStatus).toBe("unavailable");
});

test("supersedes an earlier in-flight local paint when a refusal or HTTP 403 clears history", async () => {
  const localPage = completeHistory(2);
  let localCall = 0;
  let remoteRejection = workflowError(
    "False group policy",
    "false_group_policy",
    null,
  );
  const midReadLocal = createDeferred<OrganizationPolicyHistory | null>();
  const remoteDeferred = createDeferred<OrganizationPolicyHistory | null>();
  const { getError, view } = renderPolicyHistoryRefresher({
    loadLocalPolicyHistory: () => {
      localCall += 1;
      return localCall === 1
        ? Promise.resolve(localPage)
        : midReadLocal.promise;
    },
    loadPolicyHistory: () =>
      localCall <= 2 ? remoteDeferred.promise : Promise.reject(remoteRejection),
    online: true,
  });

  let refreshPromise!: Promise<void>;
  let paintPromise!: Promise<void>;
  await act(async () => {
    refreshPromise = view.result.current.refreshOrganizationPolicyHistory();
    await Promise.resolve();
    paintPromise = view.result.current.paintLocalOrganizationPolicyHistory();
    await Promise.resolve();
  });

  // Refusal clears history and supersedes the mid-read local paint so it
  // cannot put cleared rows back.
  await act(async () => {
    remoteDeferred.reject(remoteRejection);
    await refreshPromise;
    midReadLocal.resolve(localPage);
    await paintPromise;
  });
  expect(view.result.current.history).toBeNull();
  expect(getError()).toBe("False group policy");

  // Plain HTTP 403 (lost access on org or Admins/Members) also fails closed.
  remoteRejection = workflowError("Forbidden", null, 403);
  localCall = 0;
  const { getError: getForbiddenError, view: forbiddenView } =
    renderPolicyHistoryRefresher({
      loadLocalPolicyHistory: async () => localPage,
      loadPolicyHistory: async () => {
        throw remoteRejection;
      },
      online: true,
    });
  await act(async () => {
    await forbiddenView.result.current.refreshOrganizationPolicyHistory();
  });
  expect(forbiddenView.result.current.history).toBeNull();
  expect(getForbiddenError()).toBe("Forbidden");
});

test("settles hydrationStatus to unavailable when a partial local page hits remote rejection or null, then recovers and clears own error", async () => {
  const partialLocal = pendingHistory(2);
  const completePage = completeHistory(2);
  let remoteMode: "reject" | "null" | "complete" = "reject";
  const { getError, setErrorMessage, view } = renderPolicyHistoryRefresher({
    loadLocalPolicyHistory: async () => partialLocal,
    loadPolicyHistory: async () => {
      if (remoteMode === "reject") {
        throw new Error("Workflow timed out");
      }
      return remoteMode === "null" ? null : completePage;
    },
    online: true,
  });

  // Partial local page + transient rejection -> retains page, settles to
  // "unavailable" (never stuck in "loading") alongside the error banner.
  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory();
  });
  expect(view.result.current.history).toEqual(partialLocal);
  expect(view.result.current.hydrationStatus).toBe("unavailable");
  expect(getError()).toBe("Workflow timed out");

  // Partial local page + null remote decline -> also settles to "unavailable".
  remoteMode = "null";
  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory({
      clearError: false,
    });
  });
  expect(view.result.current.history).toEqual(partialLocal);
  expect(view.result.current.hydrationStatus).toBe("unavailable");
  expect(getError()).toBe("Workflow timed out");

  // Reconnect / cursor recovery (`clearError: false`) clears this resource's
  // own prior timeout error and settles hydration to "ready".
  remoteMode = "complete";
  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory({
      clearError: false,
    });
  });
  expect(view.result.current.history).toEqual(completePage);
  expect(view.result.current.hydrationStatus).toBe("ready");
  expect(getError()).toBeNull();

  // Unrelated errors survive a `clearError: false` recovery.
  setErrorMessage("Failed to create group");
  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory({
      clearError: false,
    });
  });
  expect(getError()).toBe("Failed to create group");
});

test("retains displayed history when local head is not held yet on remote null, timeout, or offline, and clears only on purge", async () => {
  const displayed = completeHistory(2, 1);
  let localHistory: OrganizationPolicyHistory | null = displayed;
  let localReadModel: object | null = { directory: { organizationId: ORG_ID } };
  let remoteMode: "complete" | "null" | "timeout" = "complete";

  const { getError, view } = renderPolicyHistoryRefresher({
    loadLocalDirectoryAndGroups: async () => localReadModel,
    loadLocalPolicyHistory: async () => localHistory,
    loadPolicyHistory: async () => {
      if (remoteMode === "timeout") {
        throw new Error("Workflow timed out");
      }
      return remoteMode === "null" ? null : displayed;
    },
    online: true,
  });

  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory();
  });
  expect(view.result.current.history).toEqual(displayed);

  // Read model advances to v3 whose policy history is not stored locally yet:
  // `loadLocalPolicyHistory` returns null while `loadLocalDirectoryAndGroups`
  // is still present. Remote null, timeout, and offline must keep v2..v1.
  localHistory = null;
  remoteMode = "null";
  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory({
      clearError: false,
      preservePagination: true,
    });
  });
  expect(view.result.current.history).toEqual(displayed);
  expect(view.result.current.hydrationStatus).toBe("unavailable");

  remoteMode = "timeout";
  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory({
      clearError: false,
      preservePagination: true,
    });
  });
  expect(view.result.current.history).toEqual(displayed);
  expect(view.result.current.hydrationStatus).toBe("unavailable");
  expect(getError()).toBe("Workflow timed out");

  view.rerender({ online: false, scopeKey: `${ORG_ID}:user-a:db-1` });
  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory({
      clearError: false,
      preservePagination: true,
    });
  });
  expect(view.result.current.history).toEqual(displayed);
  expect(view.result.current.hydrationStatus).toBe("offline");

  // Authoritative purge removes the local read model -> clears displayed rows.
  localReadModel = null;
  await act(async () => {
    await view.result.current.refreshOrganizationPolicyHistory({
      clearError: false,
    });
  });
  expect(view.result.current.history).toBeNull();
});
