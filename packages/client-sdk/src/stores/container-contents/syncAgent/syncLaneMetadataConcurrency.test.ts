import { expect, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { createContainerContentsTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import { createDomainScope } from "../../../data/shared/domainScope";
import { createTestContainerState } from "../../../workflows/container-contents/container-state/containerState.testFixtures";
import {
  type ContainerContentsPersistence,
  defaultContainerContentsPersistence,
} from "../../../workflows/container-contents/containerPersistence";
import { createPrincipalPolicyOperation } from "../../../workflows/principals/principalPolicyService";
import {
  createContainerContentsStoreState,
  updateContainerContentsSnapshot,
} from "../state";
import { METADATA_SYNC_CONCURRENCY } from "./metadataSyncPool";
import { runContainerContentsStoreSyncIteration } from "./syncLaneIteration";

const FOLDERS = METADATA_SYNC_CONCURRENCY + 6;

/** A metadata sync that stays in flight until the test releases it. */
function gatedMetadataSync() {
  const started: string[] = [];
  const releases = new Map<string, (error?: Error) => void>();
  let inFlight = 0;
  let peak = 0;
  const sync = ({
    metadataState,
  }: {
    metadataState: { container: { id: string } };
  }) => {
    const { id } = metadataState.container;
    started.push(id);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    return new Promise<null>((resolve, reject) => {
      releases.set(id, (error) => {
        inFlight -= 1;
        if (error) reject(error);
        else resolve(null);
      });
    });
  };
  return {
    peak: () => peak,
    release: (id: string, error?: Error) => {
      const release = releases.get(id);
      releases.delete(id);
      release?.(error);
    },
    started,
    sync,
  };
}

async function untilStarted(started: readonly string[], count: number) {
  for (let turn = 0; turn < 1_000 && started.length < count; turn++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function openIteration(name: string) {
  const persistence: ContainerContentsPersistence = {
    ...defaultContainerContentsPersistence,
    listPendingCreateIntents: async () => [],
    listUnsyncedMoveIntents: async () => [],
  };
  const { execSql, close } = await createTestExecSql(name);
  const runtime = createContainerContentsTestRuntime({
    domainScope: createDomainScope(),
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
    execSql,
    organizationId: "org-1",
  });
  const state = createContainerContentsStoreState(runtime, persistence);
  const ids = Array.from({ length: FOLDERS }, (_, index) => `folder-${index}`);
  for (const id of ids) {
    state.containersById.set(
      id,
      createTestContainerState({
        id,
        organizationId: "org-1",
        parentId: null,
      }),
    );
  }
  state.documentStoresNeedPriming = false;
  updateContainerContentsSnapshot(state);
  const gate = gatedMetadataSync();
  const run = () =>
    runContainerContentsStoreSyncIteration({
      host: {
        persistContainerState: async () => ({ status: "missing" }),
        updateSnapshot: () => updateContainerContentsSnapshot(state),
      },
      policyOperation: createPrincipalPolicyOperation(),
      reconcileRestoredAccess: async () => {},
      requestRemoteReconciliation: () => {},
      state,
      syncContainerMetadata: gate.sync as never,
    });
  return { close, gate, ids, run };
}

// A new device holds no folder's metadata, and a round trip per folder in
// series is most of what its first pull waits for.
test("the sync lane syncs folders' metadata up to the batch concurrency limit", async () => {
  const { close, gate, ids, run } = await openIteration(
    "sync-lane-metadata-concurrency",
  );
  try {
    const done = run();
    await untilStarted(gate.started, METADATA_SYNC_CONCURRENCY);
    expect(gate.started).toEqual(ids.slice(0, METADATA_SYNC_CONCURRENCY));

    // A finished sync hands its place to the next folder, in listed order.
    gate.release("folder-2");
    await untilStarted(gate.started, METADATA_SYNC_CONCURRENCY + 1);
    expect(gate.started).toEqual(ids.slice(0, METADATA_SYNC_CONCURRENCY + 1));

    for (const id of ids) {
      await untilStarted(gate.started, ids.indexOf(id) + 1);
      gate.release(id);
    }
    await done;
    expect(gate.started).toEqual(ids);
    expect(gate.peak()).toBe(METADATA_SYNC_CONCURRENCY);
  } finally {
    close();
  }
});

test("a failed metadata sync starts no more and is thrown once the rest settle", async () => {
  const { close, gate, ids, run } = await openIteration(
    "sync-lane-metadata-concurrency-failure",
  );
  try {
    let settled = false;
    const done = run().finally(() => {
      settled = true;
    });
    await untilStarted(gate.started, METADATA_SYNC_CONCURRENCY);
    gate.release("folder-1", new Error("metadata sync failed"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The pass waits for the syncs still in flight, and starts no additional one.
    expect(settled).toBe(false);
    expect(gate.started).toHaveLength(METADATA_SYNC_CONCURRENCY);

    for (const id of ids.slice(0, METADATA_SYNC_CONCURRENCY)) {
      if (id !== "folder-1") gate.release(id);
    }
    await expect(done).rejects.toThrow("metadata sync failed");
    expect(gate.started).toHaveLength(METADATA_SYNC_CONCURRENCY);
  } finally {
    close();
  }
});
