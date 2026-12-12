import { expect, test } from "bun:test";
import { createReconciliationService } from "./service";
import {
  createGate,
  createOwedLaneHost,
  OWED_LANE_HOST_CONTAINER_IDS,
} from "./service.testFixtures";

test("catchUpNow crawls from watermarks, lists only the owed lanes, and forces nothing", async () => {
  let owed: ReadonlyArray<string> = [];
  let crawls = 0;
  let fullTreeRefreshes = 0;
  const forces: boolean[] = [];
  const { host, listings, steps } = createOwedLaneHost({
    owed: () => owed,
    overrides: {
      crawlTreeForCatchUp: async () => {
        crawls += 1;
        // The crawl was served `b`'s row: its lane moved past the watermark.
        owed = ["b"];
        return true;
      },
      refreshTree: async () => {
        fullTreeRefreshes += 1;
      },
      requestDocumentContentPull: (_containerId, _documents, force) => {
        forces.push(force);
      },
    },
  });
  const service = createReconciliationService(host);
  try {
    service.start();
    await service.catchUpNow();
    expect(crawls).toBe(1);
    expect(fullTreeRefreshes).toBe(0);
    expect(listings).toEqual([["b"]]);
    expect(forces).toEqual([false]);
    expect(steps).toEqual(["owed-reads"]);
  } finally {
    service.stop();
  }
});

test("catchUpNow lists every known lane and then rejects when the crawl could not list", async () => {
  const { host, listings, steps } = createOwedLaneHost({
    owed: () => [],
    overrides: {
      crawlTreeForCatchUp: async (options) => {
        options?.onListingUnavailable?.();
        return false;
      },
    },
  });
  const service = createReconciliationService(host);
  try {
    service.start();
    await expect(service.catchUpNow()).rejects.toThrow(
      "Container tree listing was unavailable",
    );
    // Nothing vouches for any lane, so each is listed before the rejection.
    expect(listings).toEqual([[...OWED_LANE_HOST_CONTAINER_IDS]]);
    expect(steps).toEqual(["owed-reads"]);
  } finally {
    service.stop();
  }
});

test("catchUpNow asked during a running catch-up runs its own crawl after it", async () => {
  const firstCrawl = createGate();
  let crawls = 0;
  const { host } = createOwedLaneHost({
    owed: () => [],
    overrides: {
      crawlTreeForCatchUp: async () => {
        crawls += 1;
        if (crawls === 1) await firstCrawl.wait;
        return true;
      },
    },
  });
  const service = createReconciliationService(host);
  try {
    service.start();
    const first = service.catchUpNow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(crawls).toBe(1);
    // The first crawl may have listed before the change behind this request.
    const second = service.catchUpNow();
    firstCrawl.open();
    await Promise.all([first, second]);
    expect(crawls).toBe(2);
  } finally {
    service.stop();
  }
});

test("catchUpNow without a tree-crawl hook rebuilds instead", async () => {
  let fullTreeRefreshes = 0;
  const forces: boolean[] = [];
  const { host, listings } = createOwedLaneHost({
    owed: () => [],
    overrides: {
      refreshTree: async () => {
        fullTreeRefreshes += 1;
      },
      requestDocumentContentPull: (_containerId, _documents, force) => {
        forces.push(force);
      },
    },
  });
  const service = createReconciliationService(host);
  try {
    service.start();
    await service.catchUpNow();
    expect(fullTreeRefreshes).toBe(1);
    expect(listings).toEqual([[...OWED_LANE_HOST_CONTAINER_IDS]]);
    expect(forces).toEqual([true, true, true]);
  } finally {
    service.stop();
  }
});

test("catchUpNow without a crawl hook queues behind a running rebuild", async () => {
  const firstTree = createGate();
  let fullTreeRefreshes = 0;
  const { host } = createOwedLaneHost({
    owed: () => [],
    overrides: {
      refreshTree: async () => {
        fullTreeRefreshes += 1;
        if (fullTreeRefreshes === 1) await firstTree.wait;
      },
    },
  });
  const service = createReconciliationService(host);
  try {
    service.start();
    const rebuild = service.reconcileNow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fullTreeRefreshes).toBe(1);
    // The running rebuild may have listed before the change behind this call.
    const catchUp = service.catchUpNow();
    firstTree.open();
    await Promise.all([rebuild, catchUp]);
    expect(fullTreeRefreshes).toBe(2);
  } finally {
    service.stop();
  }
});
