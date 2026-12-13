import { afterEach, expect, test } from "bun:test";
import {
  createMemoryBlobStore,
  type EngineClient,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  createTestTearleads,
  openWasmEngineClientForTest,
} from "../../../test/helpers/engineIntegrationHarness";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import { useIdentity } from "../identity/IdentityProvider";
import { useLogEntries } from "../logging/LogProvider";
import { useTearleadsRuntime } from "../sdk/TearleadsProvider";
import {
  bootstrapEngineLocalRootContainer,
  readEngineBoundUserId,
  recordEngineIdentityAccountBinding,
} from "./engineAuthActions";

afterEach(cleanup);

test("rust-engine AppRuntimeProvider overlays RuntimeSnapshot.infra dbStatus/dbId and emits pre-schema diagnostics", async () => {
  const captured: {
    dbId: string | null;
    dbStatus: string;
    generateKey: (() => Promise<boolean>) | null;
    logs: string[];
  } = {
    dbId: null,
    dbStatus: "idle",
    generateKey: null,
    logs: [],
  };

  function Probe() {
    const runtime = useTearleadsRuntime();
    const entries = useLogEntries();
    captured.dbStatus = runtime.infra.dbStatus;
    captured.dbId = runtime.infra.dbId;
    captured.generateKey = useIdentity().generateKey;
    captured.logs = entries.map((entry) => entry.message);
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "https://api.example.test",
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: () =>
      openWasmEngineClientForTest({
        migrate: false,
        runtimePeerSeed: "wave7b-infra-peer",
      }),
    disableLocalIdentityPersistence: true,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl: "wss://api.example.test/events",
  });

  const view = render(
    <AppRuntimeProvider
      autoProvisionEnabled={false}
      engineRuntimeMode="rust-engine"
      hostConfig={hostConfig}
    >
      <Probe />
    </AppRuntimeProvider>,
  );

  await act(async () => {
    await captured.generateKey?.();
  });

  await waitFor(
    () => {
      expect(captured.dbStatus).toBe("ready");
      expect(captured.dbId).toMatch(/^\/app-identity-.+\.db$/u);
    },
    { timeout: 10_000 },
  );

  expect(
    captured.logs.some((msg) => msg.includes("Initializing database:")),
  ).toBe(true);
  expect(
    captured.logs.some((msg) =>
      msg.includes("Database characteristics (pre-schema):"),
    ),
  ).toBe(true);
  expect(
    captured.logs.some((msg) =>
      msg.includes("Database initialized successfully:"),
    ),
  ).toBe(true);

  view.unmount();
});

test("bootstrapEngineLocalRootContainer and account binding persist round-trip in WASM Rust SQLite", async () => {
  const client: EngineClient = await openWasmEngineClientForTest({
    runtimePeerSeed: "wave7b-bootstrap-peer",
  });
  const tearleads = await createTestTearleads();
  try {
    const containerId = await bootstrapEngineLocalRootContainer(
      client,
      tearleads,
    );
    expect(containerId).toBeTruthy();
    expect(tearleads.session.containerId).toBe(containerId);

    const listed = await client.dispatch({ method: "listContainers" });
    expect(listed.kind).toBe("containers");
    if (listed.kind === "containers") {
      expect(listed.containers.some((c) => c.id === containerId)).toBe(true);
    }

    const fp = tearleads.identity.signingFingerprint;
    expect(fp).toBeTruthy();
    if (!fp) return;

    expect(
      await readEngineBoundUserId(client, "https://api.example.test", fp),
    ).toBeNull();
    await recordEngineIdentityAccountBinding(
      client,
      "https://api.example.test",
      tearleads,
      "user-bound-1",
    );
    expect(
      await readEngineBoundUserId(client, "https://api.example.test", fp),
    ).toBe("user-bound-1");
  } finally {
    await client.close();
    tearleads.dispose();
  }
});
