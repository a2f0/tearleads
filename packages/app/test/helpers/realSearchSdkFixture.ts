import { spyOn } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
  type EngineClient,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import * as DatabaseProvider from "../../src/providers/db/DatabaseProvider";
import * as UseIdentityEngineClient from "../../src/providers/engine/useIdentityEngineClient";
import * as TearleadsProvider from "../../src/providers/sdk/TearleadsProvider";
import * as SystemBootstrapProvider from "../../src/providers/system-bootstrap/SystemBootstrapProvider";
import * as UserSystemContainersProvider from "../../src/providers/system-bootstrap/UserSystemContainersProvider";
import { openWasmEngineClientForTest } from "./engineIntegrationHarness";

export async function seedEngineSearchContainer(
  engineClient: EngineClient,
  input: {
    readonly icon?: string | null | undefined;
    readonly id: string;
    readonly name: string;
    readonly parentId: string | null;
    readonly systemSlot?: string | null | undefined;
  },
): Promise<void> {
  await engineClient.dispatch({
    method: "upsertContainer",
    params: {
      displayName: input.name,
      effectiveAccessLevel: "admin",
      ...(input.icon ? { icon: input.icon } : {}),
      id: input.id,
      organizationId: "org-1",
      ...(input.parentId ? { parentId: input.parentId } : {}),
      ...(input.systemSlot ? { systemSlot: input.systemSlot } : {}),
    },
  });
}

export async function seedEngineSearchDocument(
  engineClient: EngineClient,
  input: {
    readonly containerId: string;
    readonly documentKind?: StoredDocumentKind | undefined;
    readonly fields?: Readonly<Record<string, string>> | undefined;
    readonly id: string;
    readonly text: string;
    readonly title?: string | undefined;
  },
): Promise<void> {
  await engineClient.dispatch({
    method: "saveDocument",
    params: {
      containerId: input.containerId,
      documentKind: input.documentKind ?? "note",
      ...(input.fields ? { fields: input.fields } : {}),
      localId: input.id,
      text: input.text,
      ...(input.title !== undefined ? { title: input.title } : {}),
    },
  });
}

/**
 * A real Rust WASM `EngineClient` + `EngineRuntimeShell` over an in-memory
 * SQLite database, with one root folder ("folder-root", named Home, in org-1)
 * and optionally a note in it ("doc-roadmap", titled Quarterly Roadmap, whose
 * text holds SN994411).
 */
export async function createRealSearchSdkFixture(
  dbName: string,
  options?: {
    readonly includeRoadmapDoc?: boolean;
    readonly userSystemContainers?:
      | ReadonlyArray<UserSystemContainer>
      | undefined;
  },
) {
  const engineClient = await openWasmEngineClientForTest();
  const sdk = createEngineRuntimeShell({
    blobStoreFactory: () => createMemoryBlobStore(),
  });
  await seedEngineSearchContainer(engineClient, {
    id: "folder-root",
    name: "Home",
    parentId: null,
  });
  if (options?.includeRoadmapDoc) {
    await seedEngineSearchDocument(engineClient, {
      containerId: "folder-root",
      id: "doc-roadmap",
      text: "Quarterly Roadmap\nShip hybrid search with SN994411",
      title: "Quarterly Roadmap",
    });
  }
  sdk.session.setContext({
    containerId: "folder-root",
    organizationId: "org-1",
  });

  const loggedErrors: Array<{ error: unknown; message: string }> = [];
  const runtimeInput = sdk.runtime.input();
  const runtimeSnapshot = {
    ...runtimeInput,
    auth: { ...runtimeInput.auth, authToken: null, organizationId: "org-1" },
    infra: { ...runtimeInput.infra, dbId: dbName, dbStatus: "ready" as const },
    util: {
      ...runtimeInput.util,
      logError: (message: string, error?: unknown) => {
        loggedErrors.push({ error, message });
      },
    },
  };
  const spies: Array<{ mockRestore: () => void }> = [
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
    ).mockReturnValue(options?.userSystemContainers ?? []),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(sdk),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(
      runtimeSnapshot as unknown as ReturnType<
        typeof TearleadsProvider.useTearleadsRuntime
      >,
    ),
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      engineClient,
    ),
  ];

  return {
    database: {
      close: () => {
        void engineClient.close();
      },
    },
    engineClient,
    loggedErrors,
    sdk,
    spies,
  };
}
