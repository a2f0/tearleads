import { spyOn } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import {
  type ContainerNode,
  type DocumentSearchInput,
  type DocumentSearchResult,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  useWindowStatusBarRegistration,
  WindowStateProvider,
  WindowStatusBarProvider,
} from "@tearleads/windowing";
import { cleanup, type RenderResult, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { Search } from "../../../src/mini-apps/search/Search";
import { MiniAppBusProvider } from "../../../src/mini-apps/shared/bus/bus";
import * as DatabaseProvider from "../../../src/providers/db/DatabaseProvider";
import * as TearleadsProvider from "../../../src/providers/sdk/TearleadsProvider";
import * as SystemBootstrapProvider from "../../../src/providers/system-bootstrap/SystemBootstrapProvider";
import * as UserSystemContainersProvider from "../../../src/providers/system-bootstrap/UserSystemContainersProvider";
import { AppNavigationTestProvider } from "../appNavigationTestProvider";
import {
  createFakeDocumentIndexes,
  type FakeDocumentIndexes,
} from "../engine/fakeDocumentIndexes";
import { createMiniApps } from "../miniAppBusFixtures";

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly reject: (reason?: unknown) => void;
  readonly resolve: (value: T) => void;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

export interface SpyRestorer {
  readonly mockRestore: () => void;
}

export interface SpyCleanup {
  readonly push: (...spies: ReadonlyArray<SpyRestorer>) => void;
  readonly reset: () => void;
  readonly spies: SpyRestorer[];
}

export function createSpyCleanup(options?: {
  readonly clearLocalStorage?: boolean;
  readonly resetHistory?: boolean;
}): SpyCleanup {
  const spies: SpyRestorer[] = [];
  return {
    push: (...items) => {
      spies.push(...items);
    },
    reset: () => {
      cleanup();
      while (spies.length > 0) {
        spies.pop()?.mockRestore();
      }
      if (options?.clearLocalStorage) {
        globalThis.localStorage.clear();
      }
      if (options?.resetHistory) {
        window.history.replaceState(null, "", "/");
      }
    },
    spies,
  };
}

export function makeSearchContainerNode(
  overrides?: Partial<ContainerNode>,
): ContainerNode {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    effectiveAccessLevel: "admin",
    icon: null,
    id: "root",
    kind: "container",
    metadataDocumentId: null,
    name: "Home",
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
    systemSlot: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

export function setupMockSearchRuntime(
  spies: SpyCleanup,
  options?: {
    readonly containersReady?: boolean;
    readonly documentIndexes?: FakeDocumentIndexes;
    readonly includeDatabaseAndBootstrap?: boolean;
    readonly nodes?: ReadonlyArray<ContainerNode>;
    readonly searchDocuments?: (
      input: DocumentSearchInput,
    ) => Promise<DocumentSearchResult>;
    readonly userSystemContainers?: ReadonlyArray<UserSystemContainer>;
  },
): {
  readonly documentIndexes: FakeDocumentIndexes;
  readonly loggedErrors: Array<{ error: unknown; message: string }>;
} {
  const loggedErrors: Array<{ error: unknown; message: string }> = [];
  const documentIndexes =
    options?.documentIndexes ?? createFakeDocumentIndexes();
  const storeSnapshot = {
    nodes: options?.nodes ?? [makeSearchContainerNode()],
    ready: options?.containersReady ?? true,
  };
  const containerStore = {
    getSnapshot: () => storeSnapshot,
    subscribe: () => () => undefined,
  };
  const domainScope = {};
  const searchDocuments =
    options?.searchDocuments ??
    (async () => ({ rows: [], totalCount: 0, unhydratedDocumentCount: 0 }));

  if (options?.includeDatabaseAndBootstrap) {
    spies.push(
      spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
        clearWorker: () => undefined,
        engineWait: null,
        status: "ready",
      } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
      spyOn(SystemBootstrapProvider, "useSystemBootstrap").mockReturnValue({
        isBootstrapping: false,
      } as unknown as ReturnType<
        typeof SystemBootstrapProvider.useSystemBootstrap
      >),
    );
  }

  spies.push(
    spyOn(
      UserSystemContainersProvider,
      "useUserSystemContainers",
    ).mockReturnValue(options?.userSystemContainers ?? []),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue({
      auth: { organizationId: "org-1" },
      infra: { dbStatus: "ready" },
      state: { domainScope, online: true },
      util: {
        logError: (message: string, error?: unknown) => {
          loggedErrors.push({ error, message });
        },
      },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      containerContents: {
        documentQueries: () => ({}),
        searchDocuments,
      },
      deviceFirst: {
        open: () => ({ containerStore, documentIndexes }),
      },
      documents: { getDocumentAttachmentBytes: async () => null },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );

  return { documentIndexes, loggedErrors };
}

function SearchStatusBarOutlet() {
  const registration = useWindowStatusBarRegistration();
  return registration ? (
    <div className="status-bar-outlet">{registration.content}</div>
  ) : null;
}

export function getSearchStatusBar(container: HTMLElement): HTMLElement {
  const statusBar = container.querySelector<HTMLElement>(".status-bar-outlet");
  if (!statusBar) {
    throw new Error("Expected Search to claim the status bar.");
  }
  return statusBar;
}

export function renderWithSearchProviders(
  ui: ReactElement,
  options?: {
    readonly initialPath?: string;
    readonly withStatusBar?: boolean;
  },
): RenderResult {
  const initialPath = options?.initialPath ?? "/app/search";
  const happyDomWindow = window as typeof window & {
    happyDOM?: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM?.setURL(`http://localhost${initialPath}`);
  window.history.replaceState(null, "", initialPath);
  const miniApps = createMiniApps(() => null);
  const body = options?.withStatusBar ? (
    <WindowStatusBarProvider>
      {ui}
      <SearchStatusBarOutlet />
    </WindowStatusBarProvider>
  ) : (
    ui
  );
  return render(
    <WindowStateProvider>
      <AppNavigationTestProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>{body}</MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );
}

export function renderStandaloneSearch(options?: {
  readonly initialPath?: string;
  readonly withStatusBar?: boolean;
}): RenderResult {
  return renderWithSearchProviders(<Search />, options);
}
