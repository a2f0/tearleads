import { expect, test } from "bun:test";
import {
  type RefreshRootContainerLike,
  refreshRootRemoteHydration,
} from "./remoteHydrationRefresh";

type RefreshOptions = Parameters<
  Parameters<typeof refreshRootRemoteHydration>[0]["requestHydration"]
>[0];

function serverRootContainer(input: {
  id: string;
  organizationId: string | null;
}) {
  return {
    container: {
      id: input.id,
      metadataDocumentId: `${input.id}-metadata`,
      organizationId: input.organizationId,
      parentId: null,
    },
  };
}

function localOnlyRootContainer(id: string) {
  return {
    container: {
      id,
      metadataDocumentId: null,
      organizationId: "",
      parentId: null,
    },
  };
}

function readyRefreshState(
  containerId: string | null = "root-container",
  options: {
    containers?: ReadonlyArray<[string, RefreshRootContainerLike]>;
    organizationId?: string | null;
  } = {},
) {
  return {
    containerParentIdsNeedingHydration: new Set<string | null>(),
    containersById: new Map<string, RefreshRootContainerLike>(
      options.containers ?? [],
    ),
    initialized: true,
    remoteHydrationPromise: null,
    runtime: {
      auth: {
        isAuthenticated: true,
        organizationId: options.organizationId ?? null,
      },
      infra: { dbStatus: "ready" },
      state: { containerId, online: true },
    },
  };
}

// The default (no includeActiveRootChildLane) path backs the automatic
// shared_with_you / startup catch-up discovery, which must re-list the top-level
// lane unwatermarked so a newly shared root (whose updatedAt does not bump the
// viewer's watermark) is discovered.
test("root refresh defaults to only the top-level lane, re-listed unwatermarked", async () => {
  const requests: RefreshOptions[] = [];

  await expect(
    refreshRootRemoteHydration({
      requestHydration: async (options) => {
        requests.push(options);
      },
      state: readyRefreshState("root-container"),
    }),
  ).resolves.toBe(true);

  expect(requests).toEqual([
    {
      followDiscoveredParentLanes: false,
      parentIds: [null],
      resetRootLaneWatermark: true,
    },
  ]);
});

test("root refresh can include the active root child lane for provisioned bootstrap", async () => {
  const requests: RefreshOptions[] = [];

  await expect(
    refreshRootRemoteHydration({
      includeActiveRootChildLane: true,
      requestHydration: async (options) => {
        requests.push(options);
      },
      state: readyRefreshState("root-container"),
    }),
  ).resolves.toBe(true);

  expect(requests).toEqual([
    {
      followDiscoveredParentLanes: false,
      parentIds: [null, "root-container"],
    },
  ]);
});

test("root refresh falls back to only the top-level lane before a root is known", async () => {
  const requests: RefreshOptions[] = [];

  await refreshRootRemoteHydration({
    includeActiveRootChildLane: true,
    requestHydration: async (options) => {
      requests.push(options);
    },
    state: readyRefreshState(null),
  });

  expect(requests[0]?.parentIds).toEqual([null]);
});

// Regression: after a cold-cache login the active root id is still the pre-auth
// device-first LOCAL root, but Trash lives under the reconciled SERVER root. The
// child lane must target the server root already in the tree, not the stale id,
// or the poll lists a dead lane, never pulls Trash, and spins its whole budget.
test("root refresh targets the reconciled server root, not a stale local root id", async () => {
  const requests: RefreshOptions[] = [];

  await refreshRootRemoteHydration({
    includeActiveRootChildLane: true,
    requestHydration: async (options) => {
      requests.push(options);
    },
    state: readyRefreshState("local-root", {
      containers: [
        ["local-root", localOnlyRootContainer("local-root")],
        [
          "server-root",
          serverRootContainer({ id: "server-root", organizationId: "org-1" }),
        ],
      ],
      organizationId: "org-1",
    }),
  });

  expect(requests[0]?.parentIds).toEqual([null, "server-root"]);
});

// A top-level container that belongs to another organization (a foreign shared
// root) must never be mistaken for the viewer's own root child lane.
test("root refresh ignores a foreign-organization root when resolving the child lane", async () => {
  const requests: RefreshOptions[] = [];

  await refreshRootRemoteHydration({
    includeActiveRootChildLane: true,
    requestHydration: async (options) => {
      requests.push(options);
    },
    state: readyRefreshState("local-root", {
      containers: [
        [
          "foreign-root",
          serverRootContainer({ id: "foreign-root", organizationId: "org-2" }),
        ],
      ],
      organizationId: "org-1",
    }),
  });

  expect(requests[0]?.parentIds).toEqual([null, "local-root"]);
});

test("root child-lane refresh skips the independent metadata root", async () => {
  const requests: RefreshOptions[] = [];
  const metadata = serverRootContainer({
    id: "metadata-root",
    organizationId: "org-1",
  });
  await refreshRootRemoteHydration({
    includeActiveRootChildLane: true,
    requestHydration: async (options) => {
      requests.push(options);
    },
    state: readyRefreshState("stale-local-root", {
      organizationId: "org-1",
      containers: [
        [
          "metadata-root",
          {
            container: {
              ...metadata.container,
              systemSlot: `sys_v1_${"a".repeat(43)}`,
            },
          },
        ],
        [
          "personal-root",
          serverRootContainer({ id: "personal-root", organizationId: "org-1" }),
        ],
      ],
    }),
  });
  expect(requests[0]?.parentIds).toEqual([null, "personal-root"]);
});

type ListingPass = "drains" | "leaves unlisted" | "signs out";

/**
 * A confirmed listing of `server-root`'s children. Each crawl does what its
 * pass says; the lane's check marker moves only when a crawl drains the lane.
 */
async function confirmedListing(
  passes: ReadonlyArray<ListingPass>,
  options: { checkedBefore?: boolean; serverRoot?: boolean } = {},
) {
  const state = readyRefreshState("server-root", {
    containers:
      options.serverRoot === false
        ? []
        : [
            [
              "server-root",
              serverRootContainer({
                id: "server-root",
                organizationId: "org-1",
              }),
            ],
          ],
    organizationId: "org-1",
  });
  // A marker an earlier boot left behind is older than this call.
  let checkedAt = options.checkedBefore
    ? new Date(Date.now() - 60_000).toISOString()
    : null;
  let crawls = 0;
  const listed = await refreshRootRemoteHydration({
    confirmRootChildListing: true,
    includeActiveRootChildLane: true,
    readRootChildLaneCheckedAt: async () => checkedAt,
    requestHydration: async () => {
      const pass = passes[crawls] ?? "leaves unlisted";
      crawls += 1;
      if (pass === "drains") {
        checkedAt = new Date(Date.now() + 1).toISOString();
      }
      if (pass === "signs out") state.runtime.auth.isAuthenticated = false;
    },
    state,
  });
  return { crawls, listed };
}

test("a confirmed root child listing is true once the lane drained in this call", async () => {
  expect(await confirmedListing(["drains"])).toEqual({
    crawls: 1,
    listed: true,
  });
  // The first crawl returned with the lane only queued behind another one.
  expect(await confirmedListing(["leaves unlisted", "drains"])).toEqual({
    crawls: 2,
    listed: true,
  });
});

test("a confirmed root child listing is false when the lane never drains", async () => {
  // A request that failed leaves the marker where an earlier boot put it.
  expect(await confirmedListing([], { checkedBefore: true })).toEqual({
    crawls: 3,
    listed: false,
  });
  // No server root in the tree: there is no child lane to have listed.
  expect(
    await confirmedListing(["drains", "drains", "drains"], {
      serverRoot: false,
    }),
  ).toEqual({ crawls: 3, listed: false });
  // Signing out during the listing ends it.
  expect(await confirmedListing(["signs out"])).toEqual({
    crawls: 1,
    listed: false,
  });
});
