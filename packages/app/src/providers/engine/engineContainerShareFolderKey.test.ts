import { expect, test } from "bun:test";
import {
  type ContainerContentsStoreRuntime,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  createEngineContainerStoreOperations,
  type ShareFailureReason,
  shareFailureReason,
} from "@tearleads/client-sdk/engine-workflows";
import {
  createAuthorRuntime,
  createShareWorkflowHarness,
} from "../../../test/helpers/engineContainerShareWorkflowTestHarness";

const STALE = "HTTP 409 (container_mutation_state_stale): stale";

/** Shares a folder with Bob, which the engine refuses. */
async function refusedShare(error: string, errorCode?: string) {
  const alice = await createAuthorRuntime("user-alice");
  const harness = createShareWorkflowHarness({
    onWorkflow: () => ({ error, errorCode, ok: false }),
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

test.each<[string, ShareFailureReason]>([
  ["folder_key_not_renewed", "folder_key_not_renewed"],
  ["payment_required", "payment_required"],
  ["device_removed", "own_device"],
])(
  "a share refused with %s is asked for once, and the app learns why",
  async (errorCode, reason) => {
    const refused = await refusedShare(STALE, errorCode);
    expect(shareFailureReason(refused.outcome)).toBe(reason);
    expect(refused.attempts).toBe(1);
    expect(refused.logged).toEqual([]);
  },
);

// The engine's words are pinned by its tests in `tests_remote_org_person_share.rs` and
// `tests_remote_org_shared_again.rs`.
test.each([
  [
    "without live sync",
    "a folder can be read only with installed sync credentials",
  ],
  [
    "after the server took back a history of devices",
    "keying verification refused (Verification(Rollback)): rollback detected for user_device_chain:user-bob: stored 2, candidate 0",
  ],
  ["after the engine has read a folder again that others keep changing", STALE],
])("%s the share fails once, and only the log says why", async (_, error) => {
  const refused = await refusedShare(error);
  expect(refused.outcome).toBe(false);
  expect(refused.attempts).toBe(1);
  expect(refused.logged).toEqual([
    "Failed to share container with user in engine",
  ]);
});
