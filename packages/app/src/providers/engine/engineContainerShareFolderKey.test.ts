import { expect, test } from "bun:test";
import {
  type ContainerContentsStoreRuntime,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  createEngineContainerStoreOperations,
  isFolderKeyNotRenewedError,
} from "@tearleads/client-sdk/engine-workflows";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createAuthorRuntime,
  createShareWorkflowHarness,
  createTestUserKeys,
  makeDeviceStateData,
} from "../../../test/helpers/engineContainerShareWorkflowTestHarness";

const STALE = "HTTP 409 (container_mutation_state_stale): stale";

/** Shares a folder with Bob, which the engine refuses. */
async function refusedShare(error: string, errorCode?: string) {
  const alice = await createAuthorRuntime("user-alice");
  const bob = await createTestUserKeys();
  const { encapsulationKeyPair, signingFingerprint, signingKeyPair } = alice;
  const alicesKeys = {
    encapsulationKeyFingerprint: bob.epochKemFp,
    encapsulationPublicKey: bytesToBase64(encapsulationKeyPair.publicKey),
    signingKeyFingerprint: signingFingerprint,
    signingPublicKey: bytesToBase64(signingKeyPair.signingPublicKey),
  };
  const harness = createShareWorkflowHarness({
    containerId: "folder-1",
    directoryUsers: [
      { signingKeyFingerprint: bob.signingFp, userId: "user-bob" },
    ],
    onWorkflow(kind, op, input) {
      if (op === "verifyRosterRecipient") {
        return { data: { status: "verified" }, ok: true };
      }
      if (op === "importVerifiedUser") {
        const isBob = Reflect.get(input, "userId") === "user-bob";
        return { data: isBob ? bob.importData : alicesKeys, ok: true };
      }
      if (op === "deviceStateRead") {
        const state = "b".repeat(64);
        return {
          data: makeDeviceStateData(
            3,
            state,
            bob.epochKemFp,
            bob.epochKemPkB64,
          ),
          ok: true,
        };
      }
      expect(kind).toBe("remoteContainerMutation");
      return { error, errorCode, ok: false };
    },
  });
  const logged: string[] = [];
  const { shareWithUser } = createEngineContainerStoreOperations({
    client: harness.client,
    findFreshNodeOrFallback: async (_id, fallback) => fallback,
    getApiBaseUrl: () => "https://api.tearleads.test",
    getNodes: () => [
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: "folder-1",
        kind: "container",
        name: "Plans",
        organizationId: "org-1",
        parentId: null,
        syncState: syncedContainerDocumentObjectSyncState,
        systemSlot: null,
      },
    ],
    getReady: () => true,
    getRuntime: () => alice.runtime as unknown as ContainerContentsStoreRuntime,
    getSummary: () => undefined,
    listSummaries: () => [],
    logError: (message) => {
      logged.push(String(message));
    },
    refreshLocalContainers: async () => undefined,
  });
  const outcome = await shareWithUser("folder-1", "user-bob", "write").catch(
    (error: unknown) => error,
  );
  const attempts = harness.commands.filter(
    (command) => command.method === "remoteContainerMutation",
  );
  return { attempts: attempts.length, logged, outcome };
}

test("a share without a new folder key is asked for once, and the app learns why", async () => {
  const refused = await refusedShare(STALE, "folder_key_not_renewed");
  expect(isFolderKeyNotRenewedError(refused.outcome)).toBe(true);
  expect(refused.attempts).toBe(1);
  expect(refused.logged).toEqual([]);
});

// The engine's words are pinned by its tests in `tests_remote_org_shared_again.rs`.
test.each([
  [
    "without live sync",
    "container folder-1 needs a new key before anything is encrypted for it",
  ],
  [
    "after the server took back a history of devices",
    "keying verification refused (Verification(Rollback)): rollback detected for user_device_chain:user-bob: stored 2, candidate 0",
  ],
])("%s the share fails once, and only the log says why", async (_, error) => {
  const refused = await refusedShare(error);
  expect(refused.outcome).toBe(false);
  expect(refused.attempts).toBe(1);
  expect(refused.logged).toEqual([
    "Failed to share container with user in engine",
  ]);
});

test("another outdated share is still tried again before it fails", async () => {
  const refused = await refusedShare(STALE);
  expect(refused.outcome).toBe(false);
  expect(refused.attempts).toBe(4);
  expect(refused.logged).toHaveLength(1);
});
