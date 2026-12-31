import type { Database } from "bun:sqlite";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { act, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { AppRuntimeProvider } from "../../../src/providers/AppRuntimeProvider";
import { useIdentityEngineClient } from "../../../src/providers/engine/useIdentityEngineClient";
import { useIdentity } from "../../../src/providers/identity/IdentityProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../src/providers/sdk/TearleadsProvider";
import {
  createRustEngineHostConfigForTest,
  openEngineClientForTest,
} from "../engineIntegrationHarness";
import { createWasmTestEngineClient } from "../wasmTestEngine";

export interface BootedRustEngineApp {
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly rootContainerId: string;
  readonly tearleads: Tearleads;
  readonly unmount: () => void;
}

/**
 * The harness writes its root folder without a signed history, which the engine
 * would rightly never report as verified. The client answers for it instead;
 * the check itself is tested in Rust and in `bob-and-alice`.
 */
function withVerifiedRoot(
  client: EngineClient,
  organizationId: string,
  rootContainerId: string,
): EngineClient {
  const original = client.dispatch.bind(client);
  const dispatch = ((command: Parameters<EngineClient["dispatch"]>[0]) => {
    if (command.method === "getOrganizationRoot") {
      if (command.input.organizationId === organizationId) {
        return Promise.resolve({
          kind: "organizationRoot",
          root: { localRootContainerId: null, rootContainerId },
        });
      }
      if (command.input.organizationId === null) {
        return Promise.resolve({
          kind: "organizationRoot",
          root: {
            localRootContainerId: rootContainerId,
            rootContainerId: null,
          },
        });
      }
    }
    return original(command);
  }) as EngineClient["dispatch"];
  return Object.defineProperty(client, "dispatch", {
    configurable: true,
    enumerable: true,
    value: dispatch,
    writable: true,
  });
}

/**
 * Renders `<AppRuntimeProvider>` backed by a real native Rust engine,
 * generates an identity, waits for `dbStatus === "ready"`, bootstraps a local
 * root container in Rust SQLite, and returns the live handles + cleanup
 * function.
 */
export async function bootRealEngineAppRuntime(options: {
  readonly allowLocalSeeding?: boolean | undefined;
  readonly authenticated?: boolean | undefined;
  readonly autoProvisionEnabled?: boolean | undefined;
  readonly children: ReactNode;
  readonly continuityAssetsUrl?: string | undefined;
  readonly organizationId?: string | undefined;
  readonly rootContainerId?: string | undefined;
  readonly runtimePeerSeed?: string | undefined;
  readonly userId?: string | undefined;
  /**
   * Runs the WASM engine over this database instead, for a test that writes
   * SQL beside the live engine, which the native library does not allow.
   */
  readonly wasmDatabase?: Database | undefined;
}): Promise<BootedRustEngineApp> {
  const organizationId =
    options.organizationId ?? "11111111-1111-4111-8111-111111111111";
  const rootContainerId =
    options.rootContainerId ?? "22222222-2222-4222-8222-222222222222";
  const userId = options.userId ?? "33333333-3333-4333-8333-333333333333";

  let openedClient: EngineClient | null = null;
  const baseConfig = createRustEngineHostConfigForTest(async () => {
    const openOptions = {
      allowLocalSeeding: options.allowLocalSeeding,
      migrate: false,
      runtimePeerSeed: options.runtimePeerSeed ?? "wave8a-wasm-peer",
    };
    openedClient = withVerifiedRoot(
      options.wasmDatabase
        ? await createWasmTestEngineClient({
            ...openOptions,
            database: options.wasmDatabase,
          })
        : await openEngineClientForTest(openOptions),
      organizationId,
      rootContainerId,
    );
    return openedClient;
  });
  const hostConfig = baseConfig.withOverrides({
    allowLocalSeeding: options.allowLocalSeeding === true,
    ...(options.continuityAssetsUrl
      ? { continuityAssetsUrl: options.continuityAssetsUrl }
      : {}),
  });

  const captured: {
    client: EngineClient | null;
    dbStatus: string;
    generateKey: (() => Promise<boolean>) | null;
    tearleads: Tearleads | null;
  } = {
    client: null,
    dbStatus: "idle",
    generateKey: null,
    tearleads: null,
  };

  function BootProbe() {
    captured.client = useIdentityEngineClient();
    captured.dbStatus = useTearleadsRuntime().infra.dbStatus;
    captured.generateKey = useIdentity().generateKey;
    captured.tearleads = useTearleads();
    return null;
  }

  const renderTree = (autoProvisionEnabled: boolean) => (
    <AppRuntimeProvider
      autoProvisionEnabled={autoProvisionEnabled}
      hostConfig={hostConfig}
    >
      <BootProbe />
      {options.children}
    </AppRuntimeProvider>
  );

  // Hold auto-provisioning until the harness injects `rootContainerId` and
  // session context; otherwise `SystemBootstrapProvider` can provision a
  // local-only Contacts/self-contact under an ephemeral `organizationId: ""`
  // root before this harness switches `session.containerId` to `rootContainerId`.
  const view = render(renderTree(false));

  await act(async () => {
    await captured.generateKey?.();
  });

  await waitFor(
    () => {
      if (captured.dbStatus !== "ready" || !captured.client) {
        throw new Error("Waiting for Rust engine runtime to become ready");
      }
    },
    { timeout: 15_000 },
  );

  const client = captured.client;
  const tearleads = captured.tearleads;
  if (!client || !tearleads) {
    throw new Error("Rust engine client or Tearleads SDK failed to initialize");
  }

  await act(async () => {
    await client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: "/",
        effectiveAccessLevel: "admin",
        id: rootContainerId,
        organizationId,
        rootLaneMember: true,
        ...(options.authenticated
          ? { serverCreatedAt: "2026-04-01T00:00:00.000Z" }
          : {}),
      },
    });
    tearleads.session.setContext({
      authToken: options.authenticated ? "test-auth-token" : null,
      containerId: rootContainerId,
      defaultOrganizationId: organizationId,
      isAuthenticated: options.authenticated === true,
      organizationId,
      userId: options.authenticated ? userId : null,
    });
  });
  await waitFor(() => {
    if (tearleads.session.documentContainerId !== rootContainerId) {
      throw new Error("Waiting for the session to take the root folder");
    }
    if (
      options.authenticated &&
      !tearleads.session.snapshot.rootAcknowledgments.some(
        (entry) =>
          entry.confirmed === true &&
          entry.organizationId === organizationId &&
          entry.rootContainerId === rootContainerId,
      )
    ) {
      throw new Error("Waiting for the session to confirm the root folder");
    }
  });

  if (options.autoProvisionEnabled) {
    await act(async () => {
      view.rerender(renderTree(true));
    });
  }

  return {
    client,
    organizationId,
    rootContainerId,
    tearleads,
    unmount: () => {
      view.unmount();
    },
  };
}

/** Lists `localId`s of all documents currently placed in `containerId`. */
export async function listEngineContainerDocumentIds(
  client: EngineClient,
  containerId: string,
): Promise<ReadonlyArray<string>> {
  const res = await client.dispatch({
    method: "listAllDocuments",
    options: { containerId },
  });
  if (res.kind !== "allDocuments") {
    throw new Error(`Unexpected listAllDocuments result kind: ${res.kind}`);
  }
  return res.result.documents.map((doc) => doc.localId);
}

/** Upserts a container directly into Rust SQLite for integration test setup. */
export async function upsertEngineTestContainer(
  client: EngineClient,
  params: {
    readonly displayName: string;
    readonly effectiveAccessLevel?: "admin" | "read" | "write";
    readonly id: string;
    readonly metadataDocumentId?: string;
    readonly organizationId: string;
    readonly parentId: string;
    readonly serverCreatedAt?: string;
    readonly systemSlot?: string;
  },
): Promise<void> {
  await client.dispatch({
    method: "upsertContainer",
    params: {
      effectiveAccessLevel: params.effectiveAccessLevel ?? "admin",
      ...params,
    },
  });
}
