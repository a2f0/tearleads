import { afterEach, expect, test } from "bun:test";
import type { OrganizationMembership, Tearleads } from "@tearleads/client-sdk";
import { waitFor } from "@testing-library/react";
import invariant from "invariant";
import { requestPath } from "../../../../test/helpers/dualPaneRequestSummary";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { ensureTestApiApp } from "../../../../test/helpers/msw/testApiApp";
import {
  observeReconnectSweep,
  renderLifecyclePane,
  seedLifecycleTree,
  setLifecycleNetworkMode,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleTreeCrawl,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/paneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function membershipReads(start: number): number {
  return listProxiedApiRequests()
    .slice(start)
    .filter(
      (request) =>
        request.method === "GET" &&
        requestPath(request.url) === "/organization-memberships",
    ).length;
}

/** One disconnect and acknowledged reconnect; returns the list reads it made. */
async function reconnect(
  pane: HTMLElement,
  sdk: Tearleads,
  generation: number,
  whileDisconnected: () => Promise<void> = async () => undefined,
): Promise<number> {
  using sweep = observeReconnectSweep(sdk);
  await setLifecycleNetworkMode(pane, true);
  await waitFor(() => expect(sdk.events.connected).toBe(false));
  await whileDisconnected();
  const start = listProxiedApiRequests().length;
  await setLifecycleNetworkMode(pane, false);
  await waitForLifecycleConnection(sdk, generation);
  await sweep.wait();
  await waitForLifecycleTreeCrawl(sdk);
  await waitForPaneRuntimeToSettle();
  return membershipReads(start);
}

// The session user's choice made on another device: the same account, through
// the API directly. Its hint is published to a hub that holds no socket of
// this pane, so the pane never receives it.
async function pauseOnAnotherDevice(
  sdk: Tearleads,
  organizationId: string,
  syncPaused: boolean,
): Promise<void> {
  const api = await ensureTestApiApp();
  const response = await api.fetch(
    new Request(
      `http://localhost:3001/organization-memberships/${organizationId}`,
      {
        body: JSON.stringify({ syncPaused }),
        headers: {
          Authorization: `Bearer ${sdk.session.authToken}`,
          "Content-Type": "application/json",
        },
        method: "PUT",
      },
    ),
  );
  expect(response.status).toBe(200);
}

test("a reconnect reads the membership list only when it changed while disconnected", async () => {
  useTestApiAppHandlers();
  const fixture = renderLifecyclePane(undefined, {
    engineRuntimeMode: "legacy",
  });
  await seedLifecycleTree(fixture.pane);
  const sdk = fixture.sdk();
  await waitForLifecycleConnection(sdk, 1);
  const lists: Array<readonly OrganizationMembership[]> = [];
  const unsubscribe = sdk.organizations.memberships.subscribeToMemberships(
    (list) => lists.push(list),
  );
  const organizationId = sdk.runtime.input().auth.defaultOrganizationId;
  invariant(organizationId, "Expected the personal organization");
  // The first connect held nothing, read the list, and holds it now.
  const initial = sdk.organizations.memberships.appliedRevision();
  invariant(initial, "Expected the first connect to hold a revision");

  // Unchanged: the acknowledgement names the held list, which is applied
  // again for every consumer of a refresh without a request.
  expect(await reconnect(fixture.pane, sdk, 2)).toBe(0);
  expect(sdk.organizations.memberships.appliedRevision()).toBe(initial);
  expect(lists.at(-1)?.[0]?.syncPaused).toBe(false);
  const appliedWithoutRead = lists.length;
  expect(appliedWithoutRead).toBeGreaterThan(0);

  // Changed while disconnected, hint lost: the acknowledgement's revision is
  // not the held one, so the reconnect reads and applies the new list.
  expect(
    await reconnect(fixture.pane, sdk, 3, () =>
      pauseOnAnotherDevice(sdk, organizationId, true),
    ),
  ).toBe(1);
  const paused = sdk.organizations.memberships.appliedRevision();
  expect(paused).not.toBe(initial);
  expect(lists.length).toBeGreaterThan(appliedWithoutRead);
  expect(lists.at(-1)?.[0]).toMatchObject({ organizationId, syncPaused: true });

  // The list it read is the one it holds: unchanged again, no read.
  expect(await reconnect(fixture.pane, sdk, 4)).toBe(0);
  expect(sdk.organizations.memberships.appliedRevision()).toBe(paused);

  // Back to the first list's rows is back to its revision, which this scope
  // no longer holds: it reads rather than keep the paused list.
  expect(
    await reconnect(fixture.pane, sdk, 5, () =>
      pauseOnAnotherDevice(sdk, organizationId, false),
    ),
  ).toBe(1);
  expect(sdk.organizations.memberships.appliedRevision()).toBe(initial);
  expect(lists.at(-1)?.[0]).toMatchObject({
    organizationId,
    syncPaused: false,
  });

  unsubscribe();
  await unmountLifecyclePane(fixture);
}, 120_000);
