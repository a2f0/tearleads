import { afterEach, expect, test } from "bun:test";
import { deriveContainerSystemSlot } from "@tearleads/client-sdk";
import { deriveUserEncryptionKeyPair, sha256Hex } from "@tearleads/crypto";
import { act, cleanup, waitFor } from "@testing-library/react";
import { bootRealWasmAppRuntime } from "../../../test/helpers/rustEngineStoreTestHarness";
import { runBrowserContinuitySeed } from "./browserSeedExecution";
import { runBrowserSyncRefusalsSeed } from "./browserSyncRefusalsSeed";
import { useSeedRunner } from "./SeedRunnerProvider";
import { isSeedRunnerBusy } from "./seedRunnerMachine";

afterEach(cleanup);

function deriveContactsSlot(version: 1 | 2, secretKey: Uint8Array) {
  return deriveContainerSystemSlot({
    definition: {
      namespace: "tearleads.contacts",
      projectorId: "contact",
      slotId: "contacts",
      version,
    },
    secretKey,
  });
}

function createMapAssetReader(assetMap: ReadonlyMap<string, Uint8Array>) {
  return async (relativePath: string) => {
    const bytes = assetMap.get(relativePath);
    if (!bytes) throw new Error(`Missing test asset ${relativePath}`);
    return bytes.slice();
  };
}

async function readSeededContactsSlot(
  booted: Awaited<ReturnType<typeof bootRealWasmAppRuntime>>,
): Promise<string | null> {
  const containersRes = await booted.client.dispatch({
    method: "listContainers",
  });
  expect(containersRes.kind).toBe("containers");
  if (containersRes.kind !== "containers") return null;
  const contactsNode = containersRes.containers.find(
    (c) =>
      c.parentId === booted.rootContainerId && c.displayName === "Contacts",
  );
  return contactsNode?.systemSlot ?? null;
}

function createMinimalContinuityAssetMap(): ReadonlyMap<string, Uint8Array> {
  const encoder = new TextEncoder();
  const seedJson = JSON.stringify({
    contacts: [],
    files: [],
    folders: [],
    groups: [],
    identitySeedPhrase:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    notes: [{ text: "Wave 8A Continuity Note\n\nSeeded via Rust WASM" }],
    schemaVersion: 8,
  });
  const expectationsJson = JSON.stringify({ schemaVersion: 1 });
  const seedBytes = encoder.encode(seedJson);
  const expectationsBytes = encoder.encode(expectationsJson);
  const manifestJson = JSON.stringify({
    files: [
      {
        bytes: seedBytes.byteLength,
        path: "tearleads/seed.json",
        sha256: sha256Hex(seedBytes),
      },
      {
        bytes: expectationsBytes.byteLength,
        path: "tearleads/expectations.json",
        sha256: sha256Hex(expectationsBytes),
      },
    ],
  });
  return new Map<string, Uint8Array>([
    ["manifest.json", encoder.encode(manifestJson)],
    ["tearleads/seed.json", seedBytes],
    ["tearleads/expectations.json", expectationsBytes],
  ]);
}

test("SeedRunnerProvider executes local Continuity + verification and local Sync Refusals via real Rust WASM when opted in", async () => {
  const captured: { runner: ReturnType<typeof useSeedRunner> | null } = {
    runner: null,
  };

  function Probe() {
    captured.runner = useSeedRunner();
    return null;
  }

  const booted = await bootRealWasmAppRuntime({
    allowLocalSeeding: true,
    authenticated: true,
    children: <Probe />,
    continuityAssetsUrl: "/continuity",
    runtimePeerSeed: "wave8a-seed-peer",
  });

  try {
    await waitFor(
      () => {
        expect(captured.runner?.canRunSyncRefusalsLocalOnly).toBe(true);
        expect(captured.runner?.continuityAssetsAvailable).toBe(true);
      },
      { timeout: 10_000 },
    );

    // Unwired remote-only and peer/roster options remain explicitly blocked in rust-engine mode.
    expect(captured.runner?.peerSharingSupported).toBe(false);
    expect(captured.runner?.derivedAccounts).toBe("unsupported");
    expect(captured.runner?.canRunDisasterRecovery).toBe(false);
    expect(captured.runner?.disasterRecoveryBlockedReason).toMatch(
      /not yet wired/i,
    );
    expect(captured.runner?.canRunSyncRefusalsRemote).toBe(false);
    expect(captured.runner?.syncRefusalsRemoteBlockedReason).toMatch(
      /not yet wired/i,
    );

    // Unsupported options on engine-backed runners fail closed instead of silently succeeding.
    await expect(
      runBrowserContinuitySeed({
        continuityAssetsUrl: "/continuity",
        engineClient: booted.client,
        sdk: booted.tearleads,
        shareFoldersWithUserId: "peer-user-1",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/not yet supported/i);

    await expect(
      runBrowserSyncRefusalsSeed({
        engineClient: booted.client,
        includeRemote: true,
        sdk: booted.tearleads,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/not yet supported/i);

    // 1. Local Continuity seeding + seedVerifyLocal against real WASM
    const continuityOutcome = await runBrowserContinuitySeed({
      assetReader: createMapAssetReader(createMinimalContinuityAssetMap()),
      continuityAssetsUrl: "/continuity",
      engineClient: booted.client,
      sdk: booted.tearleads,
      signal: new AbortController().signal,
    });
    expect(continuityOutcome.summary).toContain("Seeded Continuity dataset");

    // Unenrolled local seed uses v1 (signing key), never a bogus v2 slot from
    // the root recovery key (`sdk.identity.encapsulationKeyPair.secretKey`).
    const signingPrivateKey =
      booted.tearleads.identity.signingKeyPair?.signingPrivateKey;
    const rootRecoverySecret =
      booted.tearleads.identity.encapsulationKeyPair?.secretKey;
    expect(signingPrivateKey).toBeDefined();
    expect(rootRecoverySecret).toBeDefined();
    if (signingPrivateKey && rootRecoverySecret) {
      const contactsSlot = await readSeededContactsSlot(booted);
      expect(contactsSlot).toBe(await deriveContactsSlot(1, signingPrivateKey));
      expect(contactsSlot).not.toBe(
        await deriveContactsSlot(2, rootRecoverySecret),
      );
    }

    const docsRes = await booted.client.dispatch({
      method: "listAllDocuments",
    });
    expect(docsRes.kind).toBe("allDocuments");
    if (docsRes.kind === "allDocuments") {
      expect(
        docsRes.result.documents.some(
          (doc) => doc.title === "Wave 8A Continuity Note",
        ),
      ).toBe(true);
    }

    // 2. Local Sync Refusals seeding through SeedRunnerProvider
    act(() => {
      captured.runner?.startSyncRefusalsSeed({ includeRemote: false });
    });
    await waitFor(
      () => {
        expect(
          captured.runner ? isSeedRunnerBusy(captured.runner.state) : true,
        ).toBe(false);
      },
      { timeout: 15_000 },
    );
    expect(captured.runner?.state).toMatchObject({ status: "completed" });

    const noticesRes = await booted.client.dispatch({
      method: "listLocalSyncNotices",
    });
    expect(noticesRes.kind).toBe("localSyncNotices");
    if (noticesRes.kind === "localSyncNotices") {
      expect(noticesRes.notices.length).toBeGreaterThan(0);
    }
  } finally {
    booted.unmount();
  }
}, 25_000);

test("SeedRunnerProvider fails closed when Rust engine is opened without allowLocalSeeding opt-in", async () => {
  const captured: { runner: ReturnType<typeof useSeedRunner> | null } = {
    runner: null,
  };

  function Probe() {
    captured.runner = useSeedRunner();
    return null;
  }

  const booted = await bootRealWasmAppRuntime({
    allowLocalSeeding: false,
    authenticated: true,
    children: <Probe />,
    continuityAssetsUrl: "/continuity",
    runtimePeerSeed: "wave8a-seed-denied-peer",
  });

  try {
    await waitFor(() => {
      expect(captured.runner?.canRunSyncRefusalsLocalOnly).toBe(false);
      expect(captured.runner?.canRunContinuity).toBe(false);
      expect(captured.runner?.syncRefusalsLocalBlockedReason).toMatch(
        /disabled in this build/i,
      );
      expect(captured.runner?.continuityBlockedReason).toMatch(
        /disabled in this build/i,
      );
    });

    // Defense-in-depth: direct runner execution also fails closed in Rust/transport.
    await expect(
      runBrowserSyncRefusalsSeed({
        engineClient: booted.client,
        includeRemote: false,
        sdk: booted.tearleads,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/allowLocalSeeding/i);
  } finally {
    booted.unmount();
  }
}, 20_000);

test("runBrowserContinuitySeed uses epoch-1 user encryption key (at(-1)) rather than epoch-2 or root recovery key", async () => {
  const booted = await bootRealWasmAppRuntime({
    allowLocalSeeding: true,
    authenticated: true,
    children: null,
    continuityAssetsUrl: "/continuity",
    runtimePeerSeed: "wave8a-seed-epoch1-peer",
  });

  try {
    const epoch1Secret = deriveUserEncryptionKeyPair(
      new Uint8Array(32).fill(0x51),
    ).secretKey;
    const epoch2Secret = deriveUserEncryptionKeyPair(
      new Uint8Array(32).fill(0x62),
    ).secretKey;
    const baseRuntime = booted.tearleads.runtime.input();
    // `userEncryptionSecretKeys` is ordered newest-first; `.at(-1)` is epoch 1.
    const sdkWithEpochs = Object.assign(Object.create(booted.tearleads), {
      runtime: {
        ...booted.tearleads.runtime,
        input: () => ({
          ...baseRuntime,
          crypto: {
            ...baseRuntime.crypto,
            userEncryptionSecretKeys: [epoch2Secret, epoch1Secret],
          },
        }),
      },
    });

    await runBrowserContinuitySeed({
      assetReader: createMapAssetReader(createMinimalContinuityAssetMap()),
      continuityAssetsUrl: "/continuity",
      engineClient: booted.client,
      sdk: sdkWithEpochs,
      signal: new AbortController().signal,
    });

    const rootRecoverySecret =
      booted.tearleads.identity.encapsulationKeyPair?.secretKey;
    expect(rootRecoverySecret).toBeDefined();
    if (rootRecoverySecret) {
      const contactsSlot = await readSeededContactsSlot(booted);
      expect(contactsSlot).toBe(await deriveContactsSlot(2, epoch1Secret));
      expect(contactsSlot).not.toBe(await deriveContactsSlot(2, epoch2Secret));
      expect(contactsSlot).not.toBe(
        await deriveContactsSlot(2, rootRecoverySecret),
      );
    }
  } finally {
    booted.unmount();
  }
}, 25_000);
