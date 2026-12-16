import { expect, test } from "bun:test";
import {
  quietLogger,
  setGeneratedIdentity,
} from "../test/helpers/data/clientTestSupport";
import { createMemoryBlobStore } from "./data/blobs/memoryBlobStore";
import { getOrCreateDomainSyncCoordinator } from "./data/sync/syncCoordinator";
import { Tearleads } from "./Tearleads";

test("dispose() force-stops the active scope's coordinator and drops it", async () => {
  const sdk = new Tearleads({ logger: quietLogger, online: false });
  sdk.deviceFirst.open();

  const scope = sdk.domainScope;
  const coordinator = getOrCreateDomainSyncCoordinator(scope);
  let ran = 0;
  const lane = coordinator.registerLane("dispose-probe", {
    run: async () => {
      ran += 1;
    },
  });

  sdk.dispose();

  // The disposed coordinator ignores new requests — no pump can resurrect it.
  lane.requestSync();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(ran).toBe(0);

  // It was dropped from the registry: the same scope now yields a fresh
  // coordinator (the React-remount path), not the disposed one.
  expect(getOrCreateDomainSyncCoordinator(scope)).not.toBe(coordinator);
});

test("dispose() tears down coordinators across rotated scopes", async () => {
  const sdk = new Tearleads({
    blobStoreFactory: () => createMemoryBlobStore(),
    logger: quietLogger,
    online: false,
  });
  const scopeA = sdk.domainScope;
  const coordinatorA = getOrCreateDomainSyncCoordinator(scopeA);
  let ranA = 0;
  const laneA = coordinatorA.registerLane("probe-a", {
    run: async () => {
      ranA += 1;
    },
  });

  await setGeneratedIdentity(sdk.identity);
  expect(coordinatorA.isDisposed()).toBe(true);
  expect(getOrCreateDomainSyncCoordinator(scopeA)).not.toBe(coordinatorA);

  const scopeB = sdk.domainScope;
  expect(scopeB).not.toBe(scopeA);
  const coordinatorB = getOrCreateDomainSyncCoordinator(scopeB);
  let ranB = 0;
  const laneB = coordinatorB.registerLane("probe-b", {
    run: async () => {
      ranB += 1;
    },
  });

  sdk.dispose();

  laneA.requestSync();
  laneB.requestSync();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(ranA).toBe(0);
  expect(ranB).toBe(0);
  expect(getOrCreateDomainSyncCoordinator(scopeB)).not.toBe(coordinatorB);
});

test("SDK teardown retires only the coordinator it started with", () => {
  const sdk = new Tearleads({ logger: quietLogger, online: false });
  sdk.deviceFirst.open();
  const scope = sdk.domainScope;
  const old = getOrCreateDomainSyncCoordinator(scope);
  let reopened = old;
  old.subscribe(() => {
    if (old.isDisposed()) reopened = getOrCreateDomainSyncCoordinator(scope);
  });
  sdk.dispose();
  try {
    expect(reopened).not.toBe(old);
    expect(reopened.isDisposed()).toBe(false);
    expect(getOrCreateDomainSyncCoordinator(scope)).toBe(reopened);
  } finally {
    sdk.dispose();
  }
});
