import { afterEach, expect, test } from "bun:test";
import type { DocumentList } from "@tearleads/client-sdk";
import { cleanup, waitFor } from "@testing-library/react";
import {
  ATTRIBUTION_PROFILE_ID,
  ATTRIBUTION_SECOND_PROFILE_ID,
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

const projectionFor = (profileDocumentId: string) =>
  createAttributionProjection({
    users: [createAttributionRosterUser({ profileDocumentId })],
  });

const profileListFor = (title: string) =>
  createAttributionProfileDocumentList([
    createAttributionProfileDocument({
      profileDocumentId: ATTRIBUTION_PROFILE_ID,
      title,
    }),
  ]);

// Opening History or Document Info reads the roster this device holds, then
// the reconciled one arrives. Dropping the names in between showed every
// writer as a key id for as long as the second read took.
test("names read for the local roster stay while the reconciled roster binds the same profiles", async () => {
  // The first read answers at once; the read after the handoff is held open.
  const held = Promise.withResolvers<DocumentList>();
  const responses: Array<Promise<DocumentList>> = [
    Promise.resolve(profileListFor("Profile User")),
    held.promise,
  ];
  const harness = createAttributionTearleadsHarness({
    listDocuments: () => responses.shift() ?? held.promise,
    loadLocalDirectoryAndGroups: () =>
      Promise.resolve(projectionFor(ATTRIBUTION_PROFILE_ID)),
  });
  const appData = createAttributionRuntimeSnapshot();

  await withMockedTearleads(harness.tearleads, async () => {
    const view = renderAttributionLabelsHook({
      appData,
      projection: null,
      revision: 0,
    });
    await waitFor(() =>
      expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Profile User"),
    );

    // The reconciled roster binds the same profile: the name stays on screen
    // from the first render, and while its own read is still in flight.
    view.update({
      projection: projectionFor(ATTRIBUTION_PROFILE_ID),
      revision: 1,
    });
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Profile User");
    await waitFor(() => expect(harness.list).toHaveBeenCalledTimes(2));
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Profile User");
    held.resolve(profileListFor("Renamed User"));
    await waitFor(() =>
      expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Renamed User"),
    );

    // A roster that binds another profile still drops the name at once.
    view.update({
      projection: projectionFor(ATTRIBUTION_SECOND_PROFILE_ID),
      revision: 2,
    });
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBeNull();
  });
});
