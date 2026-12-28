import { afterEach, expect, test } from "bun:test";
import type { OrganizationPolicyHistory } from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useState } from "react";
import { createOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import {
  groupChange,
  organizationEntry,
  organizationHistory,
} from "../policy-history/policyHistory.testFixtures";
import { useOrgManagerPolicyHistoryRefresher } from "./useOrgManagerPolicyHistoryRefresher";

afterEach(cleanup);

const ORG_ID = "org-a";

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
  readonly loadLocalPolicyHistory: () => Promise<OrganizationPolicyHistory | null>;
  readonly loadPolicyHistory: () => Promise<OrganizationPolicyHistory | null>;
  readonly online?: boolean;
}) {
  let settledCount = 0;
  let lastError: string | null = null;
  const beginRequest = createOrgManagerRequestGuard();

  const view = renderHook(
    ({ online }) => {
      const [history, setHistory] = useState<OrganizationPolicyHistory | null>(
        null,
      );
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
          loadLocalPolicyHistory: input.loadLocalPolicyHistory,
          loadPolicyHistory: input.loadPolicyHistory,
        } as unknown as Parameters<
          typeof useOrgManagerPolicyHistoryRefresher
        >[0]["orgManagerActions"],
        setError: (next) => {
          lastError = typeof next === "function" ? next(lastError) : next;
        },
        setLoading: () => undefined,
        setOrganizationPolicyHistory: setHistory,
      });
      return { history, ...refresher };
    },
    { initialProps: { online: input.online ?? true } },
  );

  return {
    getError: () => lastError,
    getSettledCount: () => settledCount,
    view,
  };
}

test("paints local verified snapshot offline with zero remote load calls", async () => {
  let remoteCalls = 0;
  const localPage: OrganizationPolicyHistory = {
    ...organizationHistory(organizationEntry(2), organizationEntry(1)),
    isComplete: true,
  };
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
  const progressiveLocal: OrganizationPolicyHistory = {
    ...organizationHistory(
      organizationEntry(2, {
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
  const localPage: OrganizationPolicyHistory = {
    ...organizationHistory(organizationEntry(1)),
    isComplete: true,
  };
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
