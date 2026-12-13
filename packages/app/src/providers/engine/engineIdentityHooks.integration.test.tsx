import { afterEach, expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { act, cleanup, render } from "@testing-library/react";
import {
  createRustEngineHostConfigForTest,
  createTestTearleads,
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
} from "../../../test/helpers/engineIntegrationHarness";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import {
  type IdentityContextValue,
  useIdentity,
} from "../identity/IdentityProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import { finishEngineDevicePairing } from "./enginePairingAndDevices";

afterEach(cleanup);

test("IdentityProvider.recoverWithSeedPhrase opens target Rust engine on fresh install, routes via EngineClient, and rolls back on failure", async () => {
  const seedPhrase = createIdentitySeedPhrase();
  const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  const expectedFp = await toFingerprint(
    derived.signingKeyPair.signingPublicKey,
  );
  const expectedDbName = sqliteDbNameForSigningFingerprint(expectedFp);

  const openedDbNames: string[] = [];
  let recoveryCalls = 0;
  let shouldFailRecovery = true;
  const activeHarnesses: Array<
    ReturnType<typeof createWorkflowTransportHarness>
  > = [];

  const hostConfig = createRustEngineHostConfigForTest(async (opts) => {
    openedDbNames.push(opts.dbName);
    const harness = createWorkflowTransportHarness({
      onCommand: (command) => {
        if (command.method === "migrateSchema") {
          return {
            kind: "migrated",
            result: { schemaVersion: 1, tableCount: 0 },
          };
        }
        if (command.method === "getDatabaseCharacteristics") {
          return {
            characteristics: { tableCount: 0, tables: [], totalRowCount: 0 },
            kind: "databaseCharacteristics",
          };
        }
        if (command.method === "listAllDocuments") {
          return {
            kind: "allDocuments",
            result: { documents: [], totalCount: 0 },
          };
        }
        return { kind: "syncStatus", status: makeBaseSyncStatus() };
      },
      onWorkflow: (_kind, operation) => {
        if (operation === "recoverWithSeedPhrase") {
          recoveryCalls += 1;
          if (shouldFailRecovery) {
            return { error: "bad seed", ok: false, status: 400 };
          }
          return {
            data: {
              deviceId: "dev-rec-fresh",
              isRoot: false,
              organizationId: "org-rec-1",
              removedDeviceCount: 0,
              rootContainerId: "root-rec-1",
              rootSigningKeyFingerprint: expectedFp,
              status: "recovered",
              userId: "user-rec-1",
            },
            ok: true,
            sensitiveData: { token: "tok-rec-1" },
          };
        }
        return { data: {}, ok: true };
      },
    });
    activeHarnesses.push(harness);
    return harness.client;
  });

  const captured: {
    identity: IdentityContextValue | null;
    sdk: Tearleads | null;
  } = { identity: null, sdk: null };

  function Probe() {
    captured.identity = useIdentity();
    captured.sdk = useTearleads();
    return null;
  }

  const view = render(
    <AppRuntimeProvider
      autoProvisionEnabled={false}
      engineRuntimeMode="rust-engine"
      hostConfig={hostConfig}
    >
      <Probe />
    </AppRuntimeProvider>,
  );

  try {
    if (!captured.sdk || !captured.identity) {
      throw new Error("expected IdentityProvider + Tearleads");
    }
    const identity = captured.identity;
    let legacyRecoverCalls = 0;
    let legacyFinishCalls = 0;
    captured.sdk.devices.recoverWithSeedPhrase = async () => {
      legacyRecoverCalls += 1;
      return { reason: "legacy must not run", status: "unavailable" };
    };
    captured.sdk.devices.finishPairing = async () => {
      legacyFinishCalls += 1;
      return { reason: "legacy must not run", status: "unavailable" };
    };

    // 1. Fresh-install completeDevicePairing fails closed (never calls legacy).
    const freshPairHolder: {
      outcome: Awaited<
        ReturnType<IdentityContextValue["completeDevicePairing"]>
      > | null;
    } = { outcome: null };
    await act(async () => {
      freshPairHolder.outcome = await identity.completeDevicePairing(
        "pair-fresh-1",
        expectedFp,
      );
    });
    expect(freshPairHolder.outcome?.status).toBe("unavailable");
    expect(legacyFinishCalls).toBe(0);

    // 2. Fresh-install recovery failure rolls back device-backed identity to null.
    await expect(
      identity.recoverWithSeedPhrase(seedPhrase, { descriptor: null }),
    ).rejects.toThrow("bad seed");
    await act(async () => undefined);
    expect(captured.sdk.identity.signingFingerprint).toBeNull();
    expect(legacyRecoverCalls).toBe(0);
    expect(openedDbNames).toContain(expectedDbName);

    // 3. Fresh-install recovery success opens target engine, installs device-backed
    // identity, and authenticates session without calling legacy SDK.
    shouldFailRecovery = false;
    const recoveredOutcome = await identity.recoverWithSeedPhrase(seedPhrase, {
      descriptor: null,
    });
    await act(async () => undefined);
    expect(recoveredOutcome).toEqual({
      deviceId: "dev-rec-fresh",
      removedDeviceCount: 0,
      signingFingerprint: expectedFp,
      status: "recovered",
      userId: "user-rec-1",
    });
    expect(captured.sdk.identity.signingFingerprint).toBe(expectedFp);
    expect(captured.sdk.identity.signingKeyPair).toBeNull();
    expect(captured.sdk.session.isAuthenticated).toBe(true);
    expect(captured.sdk.session.authToken).toBe("tok-rec-1");
    expect(legacyRecoverCalls).toBe(0);
    expect(recoveryCalls).toBe(2);

    // Unmount AppRuntimeProvider before testing standalone helper calls.
    view.unmount();

    // 4. Standalone finishEngineDevicePairing refuses missing root public keys
    // and installs device-backed identity when root public keys arrive.
    const standaloneSdk = await createTestTearleads({ authenticated: false });
    const pairHarness = createWorkflowTransportHarness({
      onWorkflow: (_kind, operation) => {
        if (operation === "finishDevicePairing") {
          return {
            data: {
              deviceId: "dev-paired-1",
              isRoot: false,
              organizationId: "org-pair-1",
              rootContainerId: "root-pair-1",
              rootEncapsulationPublicKeyBase64: bytesToBase64(
                derived.encapsulationKeyPair.publicKey,
              ),
              rootSigningPublicKeyBase64: bytesToBase64(
                derived.signingKeyPair.signingPublicKey,
              ),
              userId: "user-rec-1",
            },
            ok: true,
            sensitiveData: { token: "tok-paired-1" },
          };
        }
        return { data: {}, ok: true };
      },
    });
    const noKeysHarness = createWorkflowTransportHarness({
      onWorkflow: () => ({
        data: { deviceId: "dev-no-keys", userId: "user-rec-1" },
        ok: true,
        sensitiveData: { token: "tok-no-keys" },
      }),
    });
    try {
      standaloneSdk.identity.destroy();
      const missingKeys = await finishEngineDevicePairing(
        noKeysHarness.client,
        standaloneSdk,
        "pair-no-keys",
        expectedFp,
      );
      expect(missingKeys.status).toBe("unavailable");
      expect(standaloneSdk.session.isAuthenticated).toBe(false);

      const paired = await finishEngineDevicePairing(
        pairHarness.client,
        standaloneSdk,
        "pair-with-keys",
        expectedFp,
      );
      expect(paired).toEqual({
        deviceId: "dev-paired-1",
        signingFingerprint: expectedFp,
        status: "paired",
        userId: "user-rec-1",
      });
      expect(standaloneSdk.identity.signingFingerprint).toBe(expectedFp);
      expect(standaloneSdk.session.authToken).toBe("tok-paired-1");
    } finally {
      await pairHarness.client.close();
      await noKeysHarness.client.close();
      standaloneSdk.dispose();
    }
  } finally {
    view.unmount();
    for (const h of activeHarnesses) {
      await h.client.close();
    }
  }
});
