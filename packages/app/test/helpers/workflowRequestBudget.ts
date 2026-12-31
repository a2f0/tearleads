import { expect } from "bun:test";
import {
  listDeliveredSocketEvents,
  listProxiedApiRequests,
} from "./msw/server";
import { requestPath } from "./pane/dualPaneRequestSummary";
import { waitForPaneRuntimeToSettle } from "./pane/paneTestUtils";
import {
  completedWorkflowRequests,
  type ExpectedWorkflowMutation,
} from "./principalPreparationRequests";
import {
  expectProxiedApiRequestBudget,
  markProxiedApiPhaseStart,
  type ProxiedApiRequestBudget,
  profileProxiedApiRequests,
  profileProxiedApiSocketEvents,
} from "./proxiedApiRequestBudget";
import { waitForCondition } from "./waitForCondition";

/** Measure a settled operation, including its resulting background convergence. */
export async function measureWorkflowRequests(input: {
  label: string;
  operation: () => Promise<void>;
  budget: ProxiedApiRequestBudget;
  mutations: readonly ExpectedWorkflowMutation[];
}) {
  await waitForPaneRuntimeToSettle(20_000);
  markProxiedApiPhaseStart(input.label);
  const start = listProxiedApiRequests().length;
  const wsStart = listDeliveredSocketEvents().length;
  await input.operation();
  // Some local-first actions return before their structural queue is registered
  // with the sync coordinator. Require the remote commits before testing idle.
  await waitForCondition(
    () =>
      input.mutations.every(
        (mutation) =>
          listProxiedApiRequests()
            .slice(start)
            .filter(
              (request) =>
                request.method === mutation.method &&
                mutation.path.test(requestPath(request.url)) &&
                request.status === 200,
            ).length >= mutation.count,
      ),
    `${input.label} did not commit its expected mutations`,
    20_000,
  );
  await waitForPaneRuntimeToSettle(20_000);
  const requests = listProxiedApiRequests().slice(start);
  profileProxiedApiRequests(input.label, start);
  profileProxiedApiSocketEvents(
    input.label,
    listDeliveredSocketEvents().slice(wsStart),
  );
  const completed = completedWorkflowRequests(requests, input.mutations);
  expectProxiedApiRequestBudget(input.label, completed, input.budget);
  for (const mutation of input.mutations) {
    const matches = completed.filter(
      (request) =>
        request.method === mutation.method &&
        mutation.path.test(requestPath(request.url)),
    );
    expect(
      matches,
      `${input.label}: ${mutation.method} ${mutation.path}`,
    ).toHaveLength(mutation.count);
    expect(
      matches.every((request) => request.status === 200),
      `${input.label}: ${mutation.method} ${mutation.path} statuses=${matches.map((request) => request.status).join(",")}`,
    ).toBe(true);
  }
  return requests;
}
