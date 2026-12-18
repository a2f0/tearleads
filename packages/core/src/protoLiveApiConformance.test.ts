import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngineProtoClients, SyncLifecycle } from "./engineProtoClients";
import { RemoteAuthWorkflowOperation } from "./generated/tearleads/engine/v1/remote_pb";
import { RemoteOrgWorkflowOperation } from "./generated/tearleads/engine/v1/remote_types_pb";
import { openNativePersistentEngine } from "./native";
import {
  getProp,
  HAS_LIVE_API,
  isRecord,
  loadAliceProvision,
  parseRemoteWorkflowPayload,
  TsBlackBoxSyncDriver,
} from "./protoLiveApiConformance.testUtils";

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
            userId: alice.userId,
          }).status,
        );
        expect(init.lifecycle).toBe(SyncLifecycle.ACTIVE);

        const claimToken = "ts-conformance-login-claim-nonce-9876543210";
        const loginOut = parseRemoteWorkflowPayload(
          await driver.runWorkflow(
            clients.remote.remoteAuthWorkflow({
              claimToken,
              installSession: true,
              operation: RemoteAuthWorkflowOperation.LOGIN,
              signingPublicKey: alice.keys.signingPk,
              signingSecretKey: alice.keys.signingSk,
              userId: alice.userId,
            }).status,
          ),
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
          expect(getProp(unredacted, "rootContainerId")).toBe(
            alice.rootContainerId,
          );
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

        parseRemoteWorkflowPayload(
          await driver.runWorkflow(
            clients.remote.remoteAuthWorkflow({
              operation: RemoteAuthWorkflowOperation.DEVICE_STATE_READ,
              recoveryPublicKey: alice.keys.rootRecoveryPk,
              selfPinRoot: true,
              signingPublicKey: alice.keys.rootSigningPk,
              userId: alice.userId,
            }).status,
          ),
        );

        const devOut = parseRemoteWorkflowPayload(
          await driver.runWorkflow(
            clients.remote.remoteAuthWorkflow({
              operation: RemoteAuthWorkflowOperation.LIST_DEVICES,
              recoveryPublicKey: alice.keys.rootRecoveryPk,
              signingPublicKey: alice.keys.rootSigningPk,
              unwrapSecretKey: alice.keys.encSk,
              userId: alice.userId,
            }).status,
          ),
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
        );
        expect(driver.invalidatedSlices.size).toBeGreaterThan(0);

        const afterLogout = await driver.applyStatus(
          clients.sync.syncLogout({ revokeSession: true }).status,
        );
        expect(afterLogout.lifecycle).toBe(SyncLifecycle.LOGGED_OUT);
      } finally {
        driver.dispose();
        engine.close();
        rmSync(dir, { force: true, recursive: true });
      }
    },
    60_000,
  );
});
