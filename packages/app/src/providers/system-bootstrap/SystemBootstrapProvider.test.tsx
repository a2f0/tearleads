import {
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import {
  type ContainerContentsStore,
  type ContainerNode,
  createDomainScope,
} from "@tearleads/client-sdk";
import { act, cleanup, render } from "@testing-library/react";
import * as ContactsStoreForContainer from "../../stores/contacts/useContactsStoreForContainer";
import * as DeviceFirstProvider from "../../stores/device-first/DeviceFirstProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import {
  accountNode,
  contactsSpec,
  systemNode,
  unnamedAccountNode,
  V1_SLOT,
  V2_SLOT,
} from "./contactsSlot.testUtils";
import {
  SystemBootstrapProvider,
  useSystemBootstrap,
} from "./SystemBootstrapProvider";
import * as UserSystemContainersProvider from "./UserSystemContainersProvider";

// The provider's own wiring, with the real run, controller and upload check
// against a store double: what holds a run back, what starts the next one,
// and what a failed listing does to the status the app reads.

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  mock.restore();
});

const advance = (ms: number) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

const ROOT = systemNode({ id: "root-1", slot: null, status: "synced" });
const RETRY_MS = 20;

/** A listing answer: the account root's children, or a failure. */
type Listing = ContainerNode[] | "unanswered" | Error;

/**
 * A signed-in install that knows only the account root. Each confirmed
 * listing of the root's children takes the next answer from `listings`, and
 * repeats the last.
 */
function mountSignedInInstall(input: {
  readonly listings: Listing[];
  readonly spec: UserSystemContainer;
}) {
  let snapshot = { nodes: [ROOT], ready: true };
  const listeners = new Set<() => void>();
  const publish = (nodes: ContainerNode[]) => {
    snapshot = { nodes: [ROOT, ...nodes], ready: true };
    for (const listener of listeners) listener();
  };
  let asked = 0;
  const refreshRootLane = mock(
    async (..._args: Parameters<ContainerContentsStore["refreshRootLane"]>) => {
      const listing =
        input.listings[Math.min(asked, input.listings.length - 1)] ?? [];
      asked += 1;
      if (listing instanceof Error) throw listing;
      if (listing === "unanswered") return false;
      publish(listing);
      return true;
    },
  );
  const ensureSystemContainer = mock(
    async (
      ..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>
    ) => null,
  );
  const store = {
    ensureSystemContainer,
    getSnapshot: () => snapshot,
    refreshRootLane,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as ContainerContentsStore;

  const logged: string[] = [];
  const errors: unknown[] = [];
  // The folders a run wrote the self contact into.
  const selfContactFolders: string[] = [];
  spyOn(
    ContactsStoreForContainer,
    "createContactsRuntimeForContainer",
  ).mockImplementation(
    (_tearleads, documentsRuntime) =>
      documentsRuntime as unknown as ReturnType<
        typeof ContactsStoreForContainer.createContactsRuntimeForContainer
      >,
  );
  spyOn(
    ContactsStoreForContainer,
    "getOrCreateContactsStoreForRuntime",
  ).mockImplementation(
    (_tearleads, runtime) =>
      ({
        ensureSelfContact: async () => {
          selfContactFolders.push(String(runtime));
          return {};
        },
        updateRuntime: () => undefined,
      }) as unknown as ReturnType<
        typeof ContactsStoreForContainer.getOrCreateContactsStoreForRuntime
      >,
  );
  const runtime = {
    auth: {
      authToken: "token",
      defaultOrganizationId: "org-1",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: "user-1",
    },
    crypto: {
      signingFingerprint: "fingerprint",
      userEncryptionSecretKeys: [new Uint8Array([1])],
    },
    infra: { dbId: "db-1", dbStatus: "ready" },
    state: {
      containerId: "root-1",
      documentContainerId: "root-1",
      domainScope: createDomainScope(),
      online: true,
    },
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>;
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(runtime);
  spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
    documents: {
      subscribe: () => () => undefined,
      workflowRuntime: (containerId: string) => containerId,
    },
    log: (message: string) => logged.push(message),
    logError: (_message: string | Error, cause?: unknown) => errors.push(cause),
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>);
  spyOn(DeviceFirstProvider, "useDeviceFirstContainerContents").mockReturnValue(
    { containerStore: store } as unknown as ReturnType<
      typeof DeviceFirstProvider.useDeviceFirstContainerContents
    >,
  );
  const systemContainers = [input.spec];
  spyOn(
    UserSystemContainersProvider,
    "useUserSystemContainers",
  ).mockReturnValue(systemContainers);

  const statuses: string[] = [];
  function Status() {
    const { status } = useSystemBootstrap();
    if (statuses.at(-1) !== status) statuses.push(status);
    return null;
  }
  render(
    <SystemBootstrapProvider accountListingRetryMs={RETRY_MS}>
      <Status />
    </SystemBootstrapProvider>,
  );
  return {
    ensureSystemContainer,
    errors,
    logged,
    publish,
    refreshRootLane,
    selfContactFolders,
    statuses,
  };
}

const CREATED_LOCALLY: Parameters<
  ContainerContentsStore["ensureSystemContainer"]
> = [
  V2_SLOT,
  "Contacts",
  {
    deferRemoteBootstrap: true,
    deferRemoteSync: true,
    icon: "theme:address-book",
    skipAdvancedManagedRoot: true,
  },
];

test("a run the account could not answer waits in its own state, and its pause asks again", async () => {
  const install = mountSignedInInstall({
    listings: ["unanswered", "unanswered", []],
    spec: contactsSpec(),
  });

  // Nothing in the tree changes between the asks: only the pauses bring them.
  await advance(0);
  expect(install.refreshRootLane).toHaveBeenCalledTimes(1);
  await advance(RETRY_MS);
  expect(install.refreshRootLane).toHaveBeenCalledTimes(2);
  await advance(RETRY_MS * 2);
  expect(install.ensureSystemContainer).toHaveBeenCalledTimes(1);
  expect(install.ensureSystemContainer.mock.calls[0]).toEqual(CREATED_LOCALLY);
  expect(install.refreshRootLane).toHaveBeenCalledTimes(3);
  expect(install.statuses).toContain("awaiting-account");
  expect(install.statuses).not.toContain("error");
});

test("a listing that is refused does not fail the bootstrap; it is asked again", async () => {
  const refused = new Error("listing refused");
  const install = mountSignedInInstall({
    listings: [refused, []],
    spec: contactsSpec(),
  });

  await advance(0);
  expect(install.refreshRootLane).toHaveBeenCalledTimes(1);
  await advance(RETRY_MS);
  expect(install.ensureSystemContainer).toHaveBeenCalledTimes(1);
  expect(install.refreshRootLane).toHaveBeenCalledTimes(2);
  // The app reads "error" as a bootstrap that failed for good.
  expect(install.statuses).not.toContain("error");
  expect(install.statuses).toContain("awaiting-account");
  expect(install.errors).toEqual([refused]);
});

test("a paired install holds its run while a listed folder has no name, and the name starts it", async () => {
  const unnamed = unnamedAccountNode("account-v1", V1_SLOT);
  const install = mountSignedInInstall({
    listings: [[unnamed]],
    spec: contactsSpec("paired"),
  });

  await advance(0);
  expect(install.refreshRootLane).toHaveBeenCalledTimes(1);
  expect(install.logged).toEqual([
    "System bootstrap: waiting for a listed system folder's name before creating Contacts",
  ]);
  // Held, not paused: several pauses pass and the account is not asked again.
  await advance(RETRY_MS * 6);
  expect(install.refreshRootLane).toHaveBeenCalledTimes(1);
  expect(install.ensureSystemContainer).not.toHaveBeenCalled();

  // The name downloads: the folder is the account's Contacts, and the run
  // that starts finds it without asking or creating anything.
  await act(async () => install.publish([accountNode("account-v1", V1_SLOT)]));
  await advance(0);
  expect(install.statuses.at(-1)).toBe("ready");
  expect(install.selfContactFolders).toEqual(["account-v1"]);
  expect(install.refreshRootLane).toHaveBeenCalledTimes(1);
  expect(install.ensureSystemContainer).not.toHaveBeenCalled();
  expect(install.statuses).not.toContain("error");
});
