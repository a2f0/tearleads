import { afterEach, expect, test } from "bun:test";
import type { OrganizationPolicyHistory } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { RoutedPolicyHistorySection } from "../../../../test/helpers/org-manager/policyHistoryRoute";
import { listPolicyVersions } from "../../../../test/helpers/org-manager/policyHistoryTable";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import { useOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import { useOrgManagerOrganizationHistoryRefresher } from "../refreshers/useOrgManagerOrganizationHistoryRefresher";
import { useOrgManagerPolicyHistoryRefresher } from "../refreshers/useOrgManagerPolicyHistoryRefresher";

afterEach(cleanup);

function page(
  versions: number[],
  nextBeforeVersion: number | null,
): OrganizationPolicyHistory {
  return {
    organizationId: "org-a",
    principalType: "organization",
    principalId: "org-a",
    nextBeforeVersion,
    entries: versions.map((version) => ({
      changes: [],
      groupChanges: [],
      createdAt: "2026-10-07T00:00:00.000Z",
      signedAt: "2026-10-07T00:00:00.000Z",
      keyEpoch: 1,
      memberCount: 1,
      signerUserId: "user-a",
      signerUserKeyFingerprint: "signer",
      stateHash: `state-${version}`,
      version,
    })),
  };
}

function Probe({
  load,
}: {
  load: ReturnType<typeof useOrgManagerActions>["loadPolicyHistory"];
}) {
  const [history, setHistory] = useState<OrganizationPolicyHistory | null>(
    page([3], 3),
  );
  const [error, setError] = useState<string | null>(null);
  const beginRequest = useOrgManagerRequestGuard("org-a");
  const orgManagerActions = {
    loadLocalDirectoryAndGroups: async () => ({}),
    loadLocalPolicyHistory: async () => null,
    loadPolicyHistory: load,
  } as unknown as ReturnType<typeof useOrgManagerActions>;
  const loadMore = useOrgManagerOrganizationHistoryRefresher({
    beginRequest,
    history,
    setError,
    setOrganizationPolicyHistory: setHistory,
    orgManagerActions,
  });
  const { refreshOrganizationPolicyHistory } =
    useOrgManagerPolicyHistoryRefresher({
      appData: {
        auth: { isAuthenticated: true, organizationId: "org-a" },
        state: { online: true },
      } as unknown as Parameters<
        typeof useOrgManagerPolicyHistoryRefresher
      >[0]["appData"],
      beginRequest,
      canLoadAuthenticatedOrgData: true,
      markOrganizationPolicyHistorySettled: () => undefined,
      orgManagerActions,
      scopeKey: "org-a",
      setError,
      setLoading: () => undefined,
      setOrganizationPolicyHistory: setHistory,
    });
  return (
    <>
      {error ? <p role="alert">{error}</p> : null}
      <button
        type="button"
        onClick={() => {
          void refreshOrganizationPolicyHistory();
        }}
      >
        Refresh history
      </button>
      <button
        type="button"
        onClick={() => {
          void refreshOrganizationPolicyHistory({
            clearError: false,
            manageLoading: false,
            preservePagination: true,
          });
        }}
      >
        Live refresh
      </button>
      <RoutedPolicyHistorySection
        directory={null}
        history={history}
        loadMore={loadMore}
      />
    </>
  );
}

test("organization pagination retries failures and carries the exclusive cursor", async () => {
  let attempts = 0;
  const waiting = Promise.withResolvers<void>();
  const view = render(
    <Probe
      load={async (beforeVersion) => {
        expect(beforeVersion).toBe(3);
        if (++attempts === 1)
          throw new Error("History temporarily unavailable");
        await waiting.promise;
        return page([2, 1], null);
      }}
    />,
  );
  fireEvent.click(view.getByRole("button", { name: "Load older changes" }));
  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain(
      "temporarily unavailable",
    ),
  );
  expect(listPolicyVersions(view.container)).toEqual([3]);
  fireEvent.click(view.getByRole("button", { name: "Load older changes" }));
  expect(
    view
      .getByRole("button", { name: "Loading older changes…" })
      .hasAttribute("disabled"),
  ).toBe(true);
  await act(async () => waiting.resolve());
  await waitFor(() =>
    expect(listPolicyVersions(view.container)).toEqual([3, 2, 1]),
  );
  expect(view.queryByRole("alert")).toBeNull();
});

test.each([
  ["Refresh history", [4, 3]],
  ["Live refresh", [4, 3, 2, 1]],
] as const)(
  "%s during older-page pagination produces %j",
  async (buttonName, expectedVersions) => {
    const waiting = Promise.withResolvers<void>();
    const view = render(
      <Probe
        load={async (beforeVersion) => {
          if (beforeVersion === undefined) {
            return page([4, 3], 3);
          }
          await waiting.promise;
          return page([2, 1], null);
        }}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: "Load older changes" }));
    fireEvent.click(view.getByRole("button", { name: buttonName }));
    await waitFor(() =>
      expect(listPolicyVersions(view.container)).toEqual([4, 3]),
    );
    await act(async () => waiting.resolve());
    await waitFor(() =>
      expect(listPolicyVersions(view.container)).toEqual([...expectedVersions]),
    );
  },
);

test.each([
  null,
  { ...page([2, 1], null), organizationId: "other" },
  page([2, 2], null),
  page([2], null),
])(
  "invalid organization pages leave the visible history intact: %j",
  async (invalid) => {
    const view = render(<Probe load={async () => invalid} />);
    fireEvent.click(view.getByRole("button", { name: "Load older changes" }));
    await waitFor(() => expect(view.getByRole("alert")).toBeTruthy());
    expect(listPolicyVersions(view.container)).toEqual([3]);
  },
);
