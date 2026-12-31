import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEngineProtoClients,
  SyncLifecycle,
} from "./engine-proto/engineProtoClients";
import { IdentityPinProvenance } from "./generated/tearleads/engine/v1/org_pb";
import { RemoteAuthWorkflowOperation } from "./generated/tearleads/engine/v1/remote_pb";
import { RemoteOrgWorkflowOperation } from "./generated/tearleads/engine/v1/remote_types_pb";
import type { SyncWorkflowResult } from "./generated/tearleads/engine/v1/sync_types_pb";
import { openNativePersistentEngine } from "./native";
import { TsBlackBoxSyncDriver } from "./protoLiveApiConformance.testUtils";

const {
  TEARLEADS_LIVE_API_ORIGIN: LIVE_ORIGIN,
  TEARLEADS_LIVE_API_PROVISION_FILE: PROVISION_FILE,
} = process.env;
const HAS_LIVE_API = Boolean(LIVE_ORIGIN && PROVISION_FILE);

interface AliceProvision {
  readonly apiOrigin: string;
  readonly deviceId: string;
  readonly keys: {
    readonly rootRecoveryPk: Uint8Array;
    readonly rootRecoverySk: Uint8Array;
    readonly rootSigningPk: Uint8Array;
    readonly rootSigningSk: Uint8Array;
  };
  readonly organizationId: string;
  readonly transparencyTrustManifestJson: string;
  readonly userId: string;
}

function decodeBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function getProp(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringField(obj: Record<string, unknown>, key: string): string {
  const val = getProp(obj, key);
  if (typeof val !== "string" || val.length === 0) {
    throw new Error(`Missing string field ${key}`);
  }
  return val;
}

function loadAliceProvision(): AliceProvision {
  if (!LIVE_ORIGIN || !PROVISION_FILE) {
    throw new Error("Live API environment variables are not set");
  }
  const parsed: unknown = JSON.parse(readFileSync(PROVISION_FILE, "utf8"));
  if (!isRecord(parsed)) {
    throw new Error("Invalid provision JSON: expected object");
  }
  const aliceRaw = getProp(parsed, "alice");
  if (!isRecord(aliceRaw)) {
    throw new Error("Invalid provision JSON: missing alice");
  }
  const devices = getProp(aliceRaw, "devices");
  if (!Array.isArray(devices) || !isRecord(devices[0])) {
    throw new Error("Invalid provision JSON: missing alice.devices[0]");
  }
  const dev = devices[0];
  return {
    apiOrigin: LIVE_ORIGIN,
    deviceId: readStringField(dev, "deviceId"),
    keys: {
      rootRecoveryPk: decodeBase64(
        readStringField(aliceRaw, "rootRecoveryPublicKeyB64"),
      ),
      rootRecoverySk: decodeBase64(
        readStringField(aliceRaw, "rootRecoverySecretKeyB64"),
      ),
      rootSigningPk: decodeBase64(
        readStringField(aliceRaw, "rootSigningPublicKeyB64"),
      ),
      rootSigningSk: decodeBase64(
        readStringField(aliceRaw, "rootSigningSecretKeyB64"),
      ),
    },
    organizationId: readStringField(aliceRaw, "organizationId"),
    transparencyTrustManifestJson: readStringField(
      parsed,
      "transparencyTrustManifestJson",
    ),
    userId: readStringField(aliceRaw, "userId"),
  };
}

function parseRemoteWorkflowPayload(
  wf: SyncWorkflowResult,
  expectedOperation: string,
): {
  readonly data: Record<string, unknown>;
  readonly requestId: bigint;
} {
  if (wf.result.case !== "remoteWorkflow") {
    throw new Error(
      `Expected remoteWorkflow result, got ${String(wf.result.case)}`,
    );
  }
  const res = wf.result.value;
  if (!res.ok) {
    throw new Error(`Remote workflow failed: ${res.error ?? "unknown error"}`);
  }
  if (res.operation !== expectedOperation) {
    throw new Error(
      `Expected operation "${expectedOperation}", got "${res.operation}"`,
    );
  }
  if (res.requestId === undefined) {
    throw new Error("RemoteWorkflowResult missing required requestId");
  }
  const parsed: unknown = JSON.parse(res.dataJson ?? "{}");
  if (!isRecord(parsed)) {
    throw new Error("Expected workflow JSON object");
  }
  return { data: parsed, requestId: res.requestId };
}

describe("TypeScript Protobuf client live-API conformance (NativeEngineHost)", () => {
  test.skipIf(!HAS_LIVE_API)(
    "drives login, one-shot secret claim, realtime WS, devices, org read model, and logout over generated TS clients",
    async () => {
      const alice = loadAliceProvision();
      const dir = mkdtempSync(join(tmpdir(), "tearleads-ts-live-conf-"));
      const blobDir = join(dir, "blobs");
      mkdirSync(blobDir, { recursive: true });
      const engine = openNativePersistentEngine(
        join(dir, "vault.sqlite"),
        new Uint8Array(32).fill(0x61),
        blobDir,
        {
          blobEncryption: {
            key: new Uint8Array(32).fill(0x62),
            namespace: "ts-live-conformance-ns",
          },
          runtimePeerSeed: "ts-live-conformance-seed",
        },
      );
      const clients = createEngineProtoClients(engine.protoTransport());
      const driver = new TsBlackBoxSyncDriver(clients, alice.apiOrigin);
      try {
        clients.system.migrateSchema({});
        const init = await driver.applyStatus(
          clients.sync.syncInit({
            apiOrigin: alice.apiOrigin,
            appKind: "note",
            deviceId: alice.deviceId,
            transparencyTrustManifestJson: alice.transparencyTrustManifestJson,
            userId: alice.userId,
          }).status,
        );
        expect(init.lifecycle).toBe(SyncLifecycle.ACTIVE);

        const opened = clients.identity.openIdentity({
          keyPairs: {
            encapsulationPublicKey: alice.keys.rootRecoveryPk,
            encapsulationSecretKey: alice.keys.rootRecoverySk,
            signingPublicKey: alice.keys.rootSigningPk,
            signingSecretKey: alice.keys.rootSigningSk,
          },
        });
        const claimToken = "ts-conformance-login-claim-nonce-9876543210";
        const loginOut = parseRemoteWorkflowPayload(
          await driver.runWorkflow(
            clients.remote.remoteAuthWorkflow({
              addDevice: true,
              claimToken,
              installSession: true,
              operation: RemoteAuthWorkflowOperation.LOGIN,
              rootSigningKeyFingerprint: opened.signingFingerprint,
              signInOnly: true,
              useOpenRootIdentity: true,
              userId: alice.userId,
            }).status,
          ),
          "login",
        );
        expect(getProp(loginOut.data, "authenticated")).toBe(true);
        expect(getProp(loginOut.data, "token")).toBeUndefined();

        const claimed = clients.remote.takeRemoteWorkflowResult({
          claimToken,
          workflowId: loginOut.requestId,
        });
        expect(claimed.found).toBe(true);
        const unredacted: unknown = JSON.parse(claimed.dataJson ?? "{}");
        expect(isRecord(unredacted)).toBe(true);
        if (isRecord(unredacted)) {
          expect(getProp(unredacted, "userId")).toBe(alice.userId);
          expect(getProp(unredacted, "organizationId")).toBe(
            alice.organizationId,
          );
          expect(getProp(unredacted, "rootContainerId")).toBeNull();
          expect(typeof getProp(unredacted, "token")).toBe("string");
        }
        const replayed = clients.remote.takeRemoteWorkflowResult({
          claimToken,
          workflowId: loginOut.requestId,
        });
        expect(replayed.found).toBe(false);
        expect(replayed.dataJson).toBeUndefined();

        await driver.applyStatus(clients.sync.syncRequestCrawl({}).status);
        await driver.applyStatus(clients.sync.syncStep({}).status);

        const rtStatus = await driver.waitForRealtimeReady();
        expect(rtStatus.authenticated).toBe(true);
        expect(rtStatus.treeReady).toBe(true);

        // A device list is only read for a root identity that is pinned.
        clients.org.setIdentityAccountBinding({
          encapsulationPublicKey: alice.keys.rootRecoveryPk,
          identityTrustDomain: alice.apiOrigin,
          provenance: IdentityPinProvenance.SELF,
          signingPublicKey: alice.keys.rootSigningPk,
          userId: alice.userId,
        });

        const devOut = parseRemoteWorkflowPayload(
          await driver.runWorkflow(
            clients.remote.remoteAuthWorkflow({
              operation: RemoteAuthWorkflowOperation.LIST_DEVICES,
              recoveryPublicKey: alice.keys.rootRecoveryPk,
              rootSigningKeyFingerprint: opened.signingFingerprint,
              signingPublicKey: alice.keys.rootSigningPk,
              useOpenRootIdentity: true,
              userId: alice.userId,
            }).status,
          ),
          "listDevices",
        );
        const listedDevices = getProp(devOut.data, "devices");
        expect(Array.isArray(listedDevices) && listedDevices.length >= 2).toBe(
          true,
        );

        const orgsOut = parseRemoteWorkflowPayload(
          await driver.runWorkflow(
            clients.remote.remoteOrgWorkflow({
              operation: RemoteOrgWorkflowOperation.LIST_USER_ORGANIZATIONS,
            }).status,
          ),
          "listUserOrganizations",
        );
        const memberships = getProp(orgsOut.data, "memberships");
        expect(
          Array.isArray(memberships) &&
            memberships.some(
              (m) =>
                isRecord(m) &&
                getProp(m, "organizationId") === alice.organizationId,
            ),
        ).toBe(true);

        parseRemoteWorkflowPayload(
          await driver.runWorkflow(
            clients.remote.remoteOrgWorkflow({
              operation: RemoteOrgWorkflowOperation.SYNC_READ_MODEL,
              organizationId: alice.organizationId,
              requesterUserId: alice.userId,
            }).status,
          ),
          "syncReadModel",
        );
        expect(driver.invalidatedSlices.size).toBeGreaterThan(0);

        const afterLogout = await driver.applyStatus(
          clients.sync.syncLogout({ revokeSession: true }).status,
        );
        expect(afterLogout.lifecycle).toBe(SyncLifecycle.LOGGED_OUT);
        for (const effect of [
          "sendHttp",
          "connectWebSocket",
          "sendWebSocket",
          "closeWebSocket",
          "invalidateSlices",
        ]) {
          expect(driver.observedEffects.has(effect)).toBe(true);
        }
      } finally {
        driver.dispose();
        engine.close();
        rmSync(dir, { force: true, recursive: true });
      }
    },
    60_000,
  );
});
