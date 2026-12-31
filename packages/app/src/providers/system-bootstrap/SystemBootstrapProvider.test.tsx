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
  type EngineClient,
} from "@tearleads/client-sdk";
import { act, cleanup, render } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/engine/fakeEngineClient";
import * as ContactsStoreForContainer from "../../stores/contacts/useContactsStoreForContainer";
import * as DeviceFirstProvider from "../../stores/device-first/DeviceFirstProvider";
import * as UseEngineDeviceEnrollment from "../engine/useEngineDeviceEnrollment";
import * as UseIdentityEngineClient from "../engine/useIdentityEngineClient";
import * as AppHostConfigProvider from "../host/AppHostConfigProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import {
  accountNode,
  contactsSpec,
  systemNode,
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
  readonly apiBaseUrl?: string | undefined;
  readonly engineClient?: EngineClient | null | undefined;
  readonly engineEnrollment?:
    | UseEngineDeviceEnrollment.EngineDeviceEnrollmentState
    | undefined;
  readonly initialNodes?: ContainerNode[] | undefined;
  readonly listings: Listing[];
  readonly spec: UserSystemContainer;
  readonly userEncryptionSecretKeys?: readonly Uint8Array[] | undefined;
}) {
  let snapshot = { nodes: [ROOT, ...(input.initialNodes ?? [])], ready: true };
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
  const userEncryptionSecretKeys =
    "userEncryptionSecretKeys" in input
      ? input.userEncryptionSecretKeys
      : [new Uint8Array([1])];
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
      userEncryptionSecretKeys,
    },
    infra: { dbId: "db-1", dbStatus: "ready" },
    state: {
      containerId: "root-1",
      documentContainerId: "root-1",
      domainScope: createDomainScope(),
      online: true,
    },
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>;
  if (input.engineClient !== undefined) {
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      input.engineClient,
    );
  }
  if (input.apiBaseUrl !== undefined) {
    spyOn(AppHostConfigProvider, "useOptionalAppHostConfig").mockReturnValue({
      apiBaseUrl: input.apiBaseUrl,
    } as ReturnType<typeof AppHostConfigProvider.useOptionalAppHostConfig>);
  }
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
  const getSystemContainers = spyOn(
    UserSystemContainersProvider,
    "useUserSystemContainers",
  ).mockReturnValue(systemContainers);
  const engineEnrollmentSpy =
    input.engineEnrollment !== undefined
      ? spyOn(
          UseEngineDeviceEnrollment,
          "useEngineDeviceEnrollment",
        ).mockReturnValue(input.engineEnrollment)
      : null;

  const statuses: string[] = [];
  function Status() {
    const { status } = useSystemBootstrap();
    if (statuses.at(-1) !== status) statuses.push(status);
    return null;
  }
  const view = render(
    <SystemBootstrapProvider accountListingRetryMs={RETRY_MS}>
      <Status />
    </SystemBootstrapProvider>,
  );
  return {
    engineEnrollmentSpy,
    ensureSystemContainer,
    errors,
    getSystemContainers,
    logged,
    publish,
    refreshRootLane,
    rerender: () =>
      view.rerender(
        <SystemBootstrapProvider accountListingRetryMs={RETRY_MS}>
          <Status />
        </SystemBootstrapProvider>,
      ),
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

test("a paired install adopts the account's v2 Contacts without creating a duplicate", async () => {
  const accountV2 = accountNode("account-v2", V2_SLOT);
  const install = mountSignedInInstall({
    listings: [[accountV2]],
    spec: contactsSpec("paired"),
  });

  await advance(0);
  expect(install.statuses.at(-1)).toBe("ready");
  expect(install.selfContactFolders.length).toBeGreaterThanOrEqual(1);
  expect(new Set(install.selfContactFolders)).toEqual(new Set(["account-v2"]));
  expect(install.refreshRootLane).toHaveBeenCalledTimes(1);
  expect(install.ensureSystemContainer).not.toHaveBeenCalled();
  expect(install.statuses).not.toContain("error");
});

test("a signed-in Rust-engine install without enrollment holds Contacts bootstrap and promotion until v2 arrives", async () => {
  const v1OnlySpec: UserSystemContainer = {
    awaitingEnrolledSlot: true,
    icon: "theme:address-book",
    kind: "contacts",
    name: "Contacts",
    provisionedAtOrganizationCreation: false,
    systemSlot: V1_SLOT,
  };
  const { client: fakeEngine } = createFakeEngineClient();

  // Empty account + no local copy: must not create a v1 Contacts folder.
  const emptyInstall = mountSignedInInstall({
    apiBaseUrl: "https://api.test",
    engineClient: fakeEngine,
    engineEnrollment: { enrollment: null, loaded: true },
    listings: [[]],
    spec: v1OnlySpec,
    userEncryptionSecretKeys: undefined,
  });
  await advance(RETRY_MS * 4);
  expect(emptyInstall.ensureSystemContainer).not.toHaveBeenCalled();
  cleanup();

  // Pre-existing local-only v1 copy on an empty account:
  // 1) Unenrolled: holds both bootstrap and promotion.
  const localV1 = systemNode({
    id: "local-v1",
    name: "Contacts",
    slot: V1_SLOT,
    status: "local-only",
  });
  const install = mountSignedInInstall({
    apiBaseUrl: "https://api.test",
    engineClient: fakeEngine,
    engineEnrollment: { enrollment: null, loaded: true },
    initialNodes: [localV1],
    listings: [[localV1]],
    spec: v1OnlySpec,
    userEncryptionSecretKeys: undefined,
  });
  await advance(RETRY_MS * 4);
  expect(install.ensureSystemContainer).not.toHaveBeenCalled();

  // 2) Enrollment resolves to v2 before UserSystemContainersProvider finishes
  //    updating its spec (still v1-only): must STILL hold rather than uploading v1!
  install.engineEnrollmentSpy?.mockReturnValue({
    enrollment: {
      chainStateHash: "hash-1",
      chainVersion: 1,
      contactsSystemSlotV2: V2_SLOT,
      deviceId: "dev-1",
      encapsulationPublicKey: "enc-pub",
      identityTrustDomain: "https://api.test",
      keyEpochCount: 1,
      keyRotationMarked: false,
      signingPublicKey: "sig-pub",
      status: "enrolled",
      updatedAt: "2026-12-29T00:00:00Z",
      userId: "user-1",
    },
    loaded: true,
  });
  install.rerender();
  await advance(RETRY_MS * 4);
  expect(install.ensureSystemContainer).not.toHaveBeenCalled();

  // 3) Once UserSystemContainersProvider publishes the v2 spec, promotion
  //    upgrades the local v1 copy onto V2_SLOT.
  install.getSystemContainers.mockReturnValue([contactsSpec()]);
  install.rerender();
  await advance(RETRY_MS * 4);
  expect(install.ensureSystemContainer).toHaveBeenCalledWith(
    V2_SLOT,
    "Contacts",
    {
      icon: "theme:address-book",
      localCopyId: "local-v1",
    },
  );
});
