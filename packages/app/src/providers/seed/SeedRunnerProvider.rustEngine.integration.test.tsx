import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { deriveContainerSystemSlot } from "@tearleads/client-sdk";
import { deriveUserEncryptionKeyPair, sha256Hex } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { act, cleanup, waitFor } from "@testing-library/react";
import { bootRealEngineAppRuntime } from "../../../test/helpers/rustEngineStoreTestHarness";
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
  booted: Awaited<ReturnType<typeof bootRealEngineAppRuntime>>,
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

function requireIdentitySecrets(
  booted: Awaited<ReturnType<typeof bootRealEngineAppRuntime>>,
) {
  const signingPrivateKey =
    booted.tearleads.identity.signingKeyPair?.signingPrivateKey;
  const rootRecoverySecret =
    booted.tearleads.identity.encapsulationKeyPair?.secretKey;
  expect(signingPrivateKey).toBeDefined();
  expect(rootRecoverySecret).toBeDefined();
  if (!signingPrivateKey || !rootRecoverySecret) {
    throw new Error("Expected initialized identity key pairs");
  }
  return { rootRecoverySecret, signingPrivateKey };
}

function runMinimalContinuitySeed(
  booted: Awaited<ReturnType<typeof bootRealEngineAppRuntime>>,
  overrides?: Partial<Parameters<typeof runBrowserContinuitySeed>[0]>,
) {
  return runBrowserContinuitySeed({
    assetReader: createMapAssetReader(createMinimalContinuityAssetMap()),
    continuityAssetsUrl: "/continuity",
    engineClient: booted.client,
    sdk: booted.tearleads,
    signal: new AbortController().signal,
    ...overrides,
  });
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

test("SeedRunnerProvider executes local Continuity + verification and local Sync Refusals via the real Rust engine when opted in", async () => {
  const captured: { runner: ReturnType<typeof useSeedRunner> | null } = {
    runner: null,
  };

  function Probe() {
    captured.runner = useSeedRunner();
    return null;
  }

  const booted = await bootRealEngineAppRuntime({
    allowLocalSeeding: true,
    authenticated: false,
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

    // 1. Local Continuity seeding + seedVerifyLocal against the real engine
    const continuityOutcome = await runMinimalContinuitySeed(booted);
    expect(continuityOutcome.summary).toContain("Seeded Continuity dataset");

    // Unenrolled local seed uses v1 (signing key), never a bogus v2 slot from
    // the root recovery key (`sdk.identity.encapsulationKeyPair.secretKey`).
    const { rootRecoverySecret, signingPrivateKey } =
      requireIdentitySecrets(booted);
    const contactsSlot = await readSeededContactsSlot(booted);
    expect(contactsSlot).toBe(await deriveContactsSlot(1, signingPrivateKey));
    expect(contactsSlot).not.toBe(
      await deriveContactsSlot(2, rootRecoverySecret),
    );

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

  const booted = await bootRealEngineAppRuntime({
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

test("runBrowserContinuitySeed refuses signed-in unenrolled installs and resolves enrolled epoch-1 v2 slot via apiBaseUrl", async () => {
  const db = new Database(":memory:");
  const userId = "33333333-3333-4333-8333-333333333333";
  const booted = await bootRealEngineAppRuntime({
    allowLocalSeeding: true,
    authenticated: true,
    children: null,
    continuityAssetsUrl: "/continuity",
    wasmDatabase: db,
    runtimePeerSeed: "wave8a-seed-enrolled-peer",
    userId,
  });

  try {
    // Signed-in without an enrolled device must refuse rather than silently
    // seeding Contacts on the pre-enrollment v1 slot.
    await expect(
      runMinimalContinuitySeed(booted, {
        apiBaseUrl: "https://api.example.test/v1",
      }),
    ).rejects.toThrow(/enrolled device epoch-1/i);

    // Production Rust-engine path: `runtime.crypto.userEncryptionSecretKeys` is
    // absent in JS; Rust resolves epoch-1 internally from `user_device_enrollments`
    // using the canonicalized `identityTrustDomain` derived from `apiBaseUrl`.
    expect(
      booted.tearleads.runtime.input().crypto.userEncryptionSecretKeys,
    ).toBeUndefined();

    const epoch1Seed = new Uint8Array(32).fill(0x51);
    const epoch2Seed = new Uint8Array(32).fill(0x62);
    const epoch1Secret = deriveUserEncryptionKeyPair(epoch1Seed).secretKey;
    const epoch2Secret = deriveUserEncryptionKeyPair(epoch2Seed).secretKey;
    db.query(
      `INSERT INTO "user_device_enrollments" (
         identity_trust_domain, user_id, status, device_id,
         signing_public_key, signing_private_key,
         encapsulation_public_key, encapsulation_secret_key,
         key_epoch_secrets, chain_version, chain_state_hash, updated_at
       ) VALUES (?, ?, 'enrolled', 'dev-enrolled-1', 'pk', 'sk', 'epk', 'esk', ?, 2, ?, '2026-04-07T00:00:00.000Z')`,
    ).run(
      "https://api.example.test",
      userId,
      JSON.stringify([bytesToBase64(epoch1Seed), bytesToBase64(epoch2Seed)]),
      "a".repeat(64),
    );

    const dispatched: Array<{ method: string; trustDomain?: unknown }> = [];
    const origDispatch = booted.client.dispatch.bind(booted.client);
    const spyClient = {
      ...booted.client,
      dispatch: ((cmd: Parameters<typeof origDispatch>[0]) => {
        if (
          cmd.method === "seedLocalContinuity" ||
          cmd.method === "seedVerifyLocal"
        ) {
          dispatched.push({
            method: cmd.method,
            trustDomain: cmd.params.identityTrustDomain,
          });
        }
        return origDispatch(cmd);
      }) as typeof origDispatch,
    };

    const outcome = await runMinimalContinuitySeed(booted, {
      apiBaseUrl: "https://api.example.test/v1/api",
      engineClient: spyClient,
    });
    expect(outcome.summary).toContain("Seeded Continuity dataset");
    expect(dispatched).toEqual([
      {
        method: "seedLocalContinuity",
        trustDomain: "https://api.example.test",
      },
      {
        method: "seedVerifyLocal",
        trustDomain: "https://api.example.test",
      },
    ]);

    const { rootRecoverySecret, signingPrivateKey } =
      requireIdentitySecrets(booted);
    const contactsSlot = await readSeededContactsSlot(booted);
    expect(contactsSlot).toBe(await deriveContactsSlot(2, epoch1Secret));
    expect(contactsSlot).not.toBe(await deriveContactsSlot(2, epoch2Secret));
    expect(contactsSlot).not.toBe(
      await deriveContactsSlot(2, rootRecoverySecret),
    );
    expect(contactsSlot).not.toBe(
      await deriveContactsSlot(1, signingPrivateKey),
    );
  } finally {
    booted.unmount();
  }
}, 25_000);
