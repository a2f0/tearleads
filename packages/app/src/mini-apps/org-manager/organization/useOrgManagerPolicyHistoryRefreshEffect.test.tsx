import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { useOrgManagerPolicyHistoryRefreshEffect } from "./useOrgManagerPolicyHistoryRefreshEffect";

afterEach(cleanup);

type PolicyHistoryRefreshInput = Parameters<
  typeof useOrgManagerPolicyHistoryRefreshEffect
>[0];

function PolicyHistoryRefreshProbe({
  input,
}: {
  input: PolicyHistoryRefreshInput;
}) {
  useOrgManagerPolicyHistoryRefreshEffect(input);
  return null;
}

function renderPolicyHistoryEffect(
  overrides: Partial<PolicyHistoryRefreshInput> = {},
) {
  const refresh = mock(
    async (_options?: { clearError?: boolean; manageLoading?: boolean }) => {},
  );
  const paintLocal = mock(async () => {});
  const baseInput: PolicyHistoryRefreshInput = {
    enabled: true,
    engineClient: null,
    online: true,
    paintLocalOrganizationPolicyHistory: paintLocal,
    readModelCursor: "cursor-1",
    refreshOrganizationPolicyHistory: refresh,
    scopeKey: "scope-a",
    visible: false,
    ...overrides,
  };
  const view = render(<PolicyHistoryRefreshProbe input={baseInput} />);
  return {
    paintLocal,
    refresh,
    update: (patch: Partial<PolicyHistoryRefreshInput>) => {
      view.rerender(
        <PolicyHistoryRefreshProbe input={{ ...baseInput, ...patch }} />,
      );
    },
  };
}

test("refreshes on entry, scope switch, readModelCursor advance, and reconnect", async () => {
  const { refresh, update } = renderPolicyHistoryEffect();
  expect(refresh).toHaveBeenCalledTimes(0);

  update({ visible: true });
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(refresh).toHaveBeenLastCalledWith({
    clearError: true,
    manageLoading: false,
  });

  update({ readModelCursor: "cursor-2", visible: true });
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  expect(refresh).toHaveBeenLastCalledWith({
    clearError: false,
    manageLoading: false,
    preservePagination: true,
  });

  update({ online: false, readModelCursor: "cursor-2", visible: true });
  expect(refresh).toHaveBeenCalledTimes(2);

  update({ online: true, readModelCursor: "cursor-2", visible: true });
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(3));
  expect(refresh).toHaveBeenLastCalledWith({
    clearError: false,
    manageLoading: false,
    preservePagination: true,
  });

  update({
    online: true,
    readModelCursor: "cursor-2",
    scopeKey: "scope-b",
    visible: true,
  });
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(4));
});

test("subscribes to onPolicyHistoryUpdated only while visible and repaints locally", async () => {
  const listeners = new Set<() => void>();
  const { paintLocal, update } = renderPolicyHistoryEffect({
    engineClient: {
      onPolicyHistoryUpdated: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  });
  expect(listeners.size).toBe(0);

  update({ visible: true });
  await waitFor(() => expect(listeners.size).toBe(1));

  for (const listener of listeners) {
    listener();
  }
  expect(paintLocal).toHaveBeenCalledTimes(1);

  update({ visible: false });
  await waitFor(() => expect(listeners.size).toBe(0));
});
