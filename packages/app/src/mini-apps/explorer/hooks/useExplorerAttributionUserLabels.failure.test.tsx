import { afterEach, expect, test } from "bun:test";
import type { DocumentList } from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import {
  ATTRIBUTION_PROFILE_ID,
  ATTRIBUTION_USER_ID,
  createAttributionProfileDocument,
  createAttributionProfileDocumentList,
  createAttributionProjection,
  createAttributionRosterUser,
  createAttributionRuntimeSnapshot,
  createAttributionTearleadsHarness,
  renderAttributionLabelsHook,
  withMockedTearleads,
} from "../../../../test/helpers/explorer-hooks/attributionTestFixtures";

afterEach(() => cleanup());

const singleUserProjection = () =>
  createAttributionProjection({
    users: [
      createAttributionRosterUser({
        profileDocumentId: ATTRIBUTION_PROFILE_ID,
      }),
    ],
  });

test("a cancelled local query cannot publish stale names", async () => {
  const pending = Promise.withResolvers<DocumentList>();
  const harness = createAttributionTearleadsHarness({
    listDocuments: () => pending.promise,
  });

  await withMockedTearleads(harness.tearleads, async () => {
    const view = renderAttributionLabelsHook({
      appData: createAttributionRuntimeSnapshot(),
      projection: singleUserProjection(),
      revision: 1,
    });
    await waitFor(() => expect(harness.list).toHaveBeenCalledTimes(1));

    view.update({
      appData: createAttributionRuntimeSnapshot({ isAuthenticated: false }),
    });
    await act(async () => {
      pending.resolve(
        createAttributionProfileDocumentList([
          createAttributionProfileDocument({
            profileDocumentId: ATTRIBUTION_PROFILE_ID,
            title: "Too Late",
          }),
        ]),
      );
      await pending.promise;
    });

    expect(view.result.current(ATTRIBUTION_USER_ID)).toBeNull();
    expect(harness.logError).toHaveBeenCalledTimes(0);
  });
});

test("a failed local query is contained and leaves attribution unnamed", async () => {
  const failure = new Error("local projection failed");
  const harness = createAttributionTearleadsHarness({
    listDocuments: () => Promise.reject(failure),
  });

  await withMockedTearleads(harness.tearleads, async () => {
    const view = renderAttributionLabelsHook({
      appData: createAttributionRuntimeSnapshot(),
      projection: singleUserProjection(),
      revision: 1,
    });
    await waitFor(() => expect(harness.logError).toHaveBeenCalledTimes(1));

    expect(harness.logError).toHaveBeenCalledWith(
      "Failed to load local explorer attribution roster display names",
      failure,
    );
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBeNull();
    expect(harness.open).toHaveBeenCalledTimes(0);
  });
});
