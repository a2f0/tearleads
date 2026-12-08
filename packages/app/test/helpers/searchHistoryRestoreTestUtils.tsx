import { spyOn } from "bun:test";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import {
  createMemoryBlobStore,
  defaultContainerContentsPersistence,
  defaultDocumentsPersistence,
  initializeStoredDocumentKind,
  Tearleads,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  RoutedPane,
  useMiniAppRouteSegments,
  WindowStateProvider,
} from "@tearleads/windowing";
import {
  act,
  fireEvent,
  type RenderResult,
  render,
} from "@testing-library/react";
import { Search } from "../../src/mini-apps/search/Search";
import {
  MiniAppBusProvider,
  useMiniAppBusActions,
} from "../../src/mini-apps/shared/bus/bus";
import * as DatabaseProvider from "../../src/providers/db/DatabaseProvider";
import * as TearleadsProvider from "../../src/providers/sdk/TearleadsProvider";
import * as SystemBootstrapProvider from "../../src/providers/system-bootstrap/SystemBootstrapProvider";
import * as UserSystemContainersProvider from "../../src/providers/system-bootstrap/UserSystemContainersProvider";
import { AppNavigationTestProvider } from "./appNavigationTestProvider";
import { createMiniApps, EmptyMiniApp } from "./miniAppBusFixtures";

interface HistoryRecord {
  readonly path: string;
  readonly state: unknown;
}

function resolveHistoryPath(url?: string | URL | null): string {
  if (typeof url === "string") return url;
  return url instanceof URL ? url.pathname : window.location.pathname;
}

export function installBrowserHistoryHarness(initialPath: string) {
  const happyDomWindow = window as typeof window & {
    happyDOM?: { setURL: (url: string) => void };
  };
  const original = {
    back: window.history.back,
    forward: window.history.forward,
    pushState: window.history.pushState,
    replaceState: window.history.replaceState,
  };
  const stack: HistoryRecord[] = [{ path: initialPath, state: null }];
  let index = 0;

  const sync = (record: HistoryRecord) => {
    happyDomWindow.happyDOM?.setURL(`http://localhost${record.path}`);
    original.replaceState.call(window.history, record.state, "", record.path);
  };
  sync(stack[0] as HistoryRecord);

  window.history.pushState = (data, _unused, url) => {
    stack.splice(index + 1);
    stack.push({ path: resolveHistoryPath(url), state: structuredClone(data) });
    index = stack.length - 1;
    sync(stack[index] as HistoryRecord);
  };
  window.history.replaceState = (data, _unused, url) => {
    stack[index] = {
      path: resolveHistoryPath(url),
      state: structuredClone(data),
    };
    sync(stack[index] as HistoryRecord);
  };
  window.history.back = () => {
    if (index <= 0) return;
    index -= 1;
    const target = stack[index] as HistoryRecord;
    sync(target);
    window.dispatchEvent(
      new PopStateEvent("popstate", { state: target.state }),
    );
  };
  window.history.forward = () => {
    if (index >= stack.length - 1) return;
    index += 1;
    const target = stack[index] as HistoryRecord;
    sync(target);
    window.dispatchEvent(
      new PopStateEvent("popstate", { state: target.state }),
    );
  };

  return {
    restore: () => {
      window.history.back = original.back;
      window.history.forward = original.forward;
      window.history.pushState = original.pushState;
      window.history.replaceState = original.replaceState;
      happyDomWindow.happyDOM?.setURL("http://localhost/");
      window.history.replaceState(null, "", "/");
    },
  };
}

export async function seedSearchNote(
  execSql: ExecSql,
  input: {
    readonly containerId: string;
    readonly id: string;
    readonly text: string;
    readonly title: string;
  },
) {
  const doc = await createDocument(`peer-${input.id}`);
  try {
    initializeStoredDocumentKind(doc, "note");
    doc.getText("text").insert(0, input.text);
    doc.commit();
    const version = encodeVersionVector(doc);
    await defaultDocumentsPersistence.createDocumentWithHistoryCheckpoint(
      execSql,
      {
        accessEpoch: 1,
        containerId: input.containerId,
        documentId: null,
        documentKind: "note",
        id: input.id,
        snapshotEndVersion: version,
        text: input.title,
        title: input.title,
      },
      {
        endVersionVector: version,
        snapshot: bytesToBase64(exportFullHistorySnapshot(doc)),
      },
      { updatedAt: "2026-01-02T00:00:00.000Z" },
      async () => undefined,
    );
  } finally {
    doc.free();
  }
}

export async function createSearchShellFixture(
  dbName: string,
  activeSpies: Array<{ mockRestore: () => void }>,
) {
  const database = await createTestExecSql(dbName);
  const execSql = database.execSql as ExecSql;
  // An explicit origin, so background sync reaches the MSW handlers whatever
  // URL an earlier file in the same test process left the window at.
  const sdk = new Tearleads({
    apiBaseUrl: "http://localhost:3001",
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { execSql, id: dbName },
    documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  });
  await defaultContainerContentsPersistence.ensureSchema(execSql);
  await defaultDocumentsPersistence.ensureSchema(execSql);
  for (const folder of [
    { id: "folder-root", name: "Home", parentId: null },
    { id: "folder-work", name: "Work", parentId: "folder-root" },
  ]) {
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: folder.id,
        metadataDocumentId: null,
        name: folder.name,
        organizationId: "org-1",
        parentId: folder.parentId,
        systemSlot: null,
      },
      null,
      { localUpdatedAt: "2026-01-01T00:00:00.000Z" },
    );
  }
  await seedSearchNote(execSql, {
    containerId: "folder-root",
    id: "doc-roadmap",
    text: "Quarterly Roadmap\nShip hybrid search SN994411",
    title: "Quarterly Roadmap",
  });
  await seedSearchNote(execSql, {
    containerId: "folder-work",
    id: "doc-budget",
    text: "Work Budget\nReview Q4 budget plan",
    title: "Work Budget",
  });
  sdk.session.setContext({
    authToken: "token-1",
    containerId: "folder-root",
    isAuthenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  sdk.deviceFirst
    .open()
    .view.updateRuntime(sdk.containerContents.workflowRuntime());

  const runtimeInput = sdk.runtime.input();
  const buildSnapshot = (domainScope: typeof runtimeInput.state.domainScope) =>
    ({
      ...runtimeInput,
      auth: { ...runtimeInput.auth, authToken: null, organizationId: "org-1" },
      infra: {
        ...runtimeInput.infra,
        dbId: dbName,
        dbStatus: "ready" as const,
      },
      state: { ...runtimeInput.state, domainScope },
      util: { ...runtimeInput.util, logError: () => undefined },
    }) as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>;
  let runtimeSnapshot = buildSnapshot(sdk.domainScope);

  activeSpies.push(
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      clearWorker: () => undefined,
      status: "ready",
      waitingForAnotherTab: false,
    } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
    spyOn(SystemBootstrapProvider, "useSystemBootstrap").mockReturnValue({
      isBootstrapping: false,
    } as unknown as ReturnType<
      typeof SystemBootstrapProvider.useSystemBootstrap
    >),
    spyOn(
      UserSystemContainersProvider,
      "useUserSystemContainers",
    ).mockReturnValue([]),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(sdk),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
      () => runtimeSnapshot,
    ),
  );

  return {
    database,
    execSql,
    rotateDomainScope: () => {
      sdk.session.setContext({
        authToken: null,
        containerId: null,
        defaultOrganizationId: null,
        isAuthenticated: false,
        isRoot: false,
        organizationId: null,
        userId: null,
      });
      runtimeSnapshot = buildSnapshot(sdk.domainScope);
    },
    sdk,
  };
}

function ExplorerProbe() {
  const { pathSegments, setPathSegments } = useMiniAppRouteSegments("explorer");
  const { openMiniApp } = useMiniAppBusActions();
  return (
    <div>
      <output data-testid="explorer-route">{pathSegments.join("/")}</output>
      <button
        onClick={() => setPathSegments([...pathSegments, "info"])}
        type="button"
      >
        Open Info
      </button>
      <button
        onClick={() =>
          openMiniApp({
            appId: "search",
            message: {
              appId: "search",
              scope: {
                containerId: "folder-work",
                includeSubfolders: true,
                kind: "folder",
              },
              type: "set-scope",
            },
            pathSegments: ["containers", "folder-work"],
          })
        }
        type="button"
      >
        Search Work Folder
      </button>
    </div>
  );
}

function ShellNavActions() {
  const { openMiniApp } = useMiniAppBusActions();
  return (
    <button
      onClick={() =>
        openMiniApp({
          appId: "search",
          pathSegments: ["containers", "folder-work"],
        })
      }
      type="button"
    >
      Push Work Search
    </button>
  );
}

export function renderRoutedSearchShell(): RenderResult {
  const apps = {
    ...createMiniApps(EmptyMiniApp),
    explorer: { createComponent: () => ExplorerProbe, title: "Explorer" },
    search: { createComponent: () => Search, title: "Search" },
  };
  return render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        launcher={{ apps, homeAppId: "explorer" }}
        mode="routed"
      >
        <MiniAppBusProvider>
          <ShellNavActions />
          <RoutedPane menuIcon={<span>M</span>} />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );
}

export function clickHistoryButton(
  view: RenderResult,
  name: "Back" | "Forward",
): void {
  act(() => {
    fireEvent.click(view.getByRole("button", { name }));
  });
}
