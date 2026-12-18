import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEngineProtoClients,
  type EngineProtoClients,
  RealtimeState,
  SyncHttpMethod,
  SyncLifecycle,
} from "./engineProtoClients";
import { RemoteAuthWorkflowOperation } from "./generated/tearleads/engine/v1/remote_pb";
import { RemoteOrgWorkflowOperation } from "./generated/tearleads/engine/v1/remote_types_pb";
import type {
  HostEffect,
  SendHttpEffect,
  SyncStatus,
  SyncWorkflowResult,
} from "./generated/tearleads/engine/v1/sync_types_pb";
import { openNativePersistentEngine } from "./native";

const {
  TEARLEADS_LIVE_API_ORIGIN: LIVE_ORIGIN,
  TEARLEADS_LIVE_API_PROVISION_FILE: PROVISION_FILE,
} = process.env;
const HAS_LIVE_API = Boolean(LIVE_ORIGIN && PROVISION_FILE);

interface AliceProvision {
  readonly apiOrigin: string;
  readonly deviceId: string;
  readonly encSk: Uint8Array;
  readonly organizationId: string;
  readonly rootContainerId: string;
  readonly rootRecoveryPk: Uint8Array;
  readonly rootSigningPk: Uint8Array;
  readonly signingPk: Uint8Array;
  readonly signingSk: Uint8Array;
  readonly userId: string;
}

function decodeBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function getProp(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

function readStringField(obj: Record<string, unknown>, key: string): string {
  const val = getProp(obj, key);
  if (typeof val !== "string" || val.length === 0) {
    throw new Error(`Missing string field ${key}`);
  }
  return val;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loadAliceProvision(): AliceProvision {
  if (!LIVE_ORIGIN || !PROVISION_FILE) {
    throw new Error("Live API environment variables are not set");
  }
  const parsed: unknown = JSON.parse(readFileSync(PROVISION_FILE, "utf8"));
  const aliceRaw = isRecord(parsed) ? getProp(parsed, "alice") : undefined;
  if (!isRecord(aliceRaw)) {
    throw new Error("Invalid provision JSON: missing alice");
  }
  const alice = aliceRaw;
  const devices = getProp(alice, "devices");
  if (!Array.isArray(devices) || !isRecord(devices[0])) {
    throw new Error("Invalid provision JSON: missing alice.devices[0]");
  }
  const dev = devices[0];
  return {
    apiOrigin: LIVE_ORIGIN,
    deviceId: readStringField(dev, "deviceId"),
    encSk: decodeBase64(readStringField(dev, "encapsulationSecretKeyB64")),
    organizationId: readStringField(alice, "organizationId"),
    rootContainerId: readStringField(alice, "rootContainerId"),
    rootRecoveryPk: decodeBase64(
      readStringField(alice, "rootRecoveryPublicKeyB64"),
    ),
    rootSigningPk: decodeBase64(
      readStringField(alice, "rootSigningPublicKeyB64"),
    ),
    signingPk: decodeBase64(readStringField(dev, "signingPublicKeyB64")),
    signingSk: decodeBase64(readStringField(dev, "signingSecretKeyB64")),
    userId: readStringField(alice, "userId"),
  };
}

function httpMethodName(method: SyncHttpMethod): string {
  switch (method) {
    case SyncHttpMethod.GET:
      return "GET";
    case SyncHttpMethod.POST:
      return "POST";
    case SyncHttpMethod.PUT:
      return "PUT";
    case SyncHttpMethod.PATCH:
      return "PATCH";
    case SyncHttpMethod.DELETE:
      return "DELETE";
    default:
      throw new Error(`Unsupported SyncHttpMethod: ${String(method)}`);
  }
}

class TsBlackBoxSyncDriver {
  readonly clients: EngineProtoClients;
  readonly invalidatedSlices = new Set<string>();
  readonly observedWorkflows: SyncWorkflowResult[] = [];
  private ws: WebSocket | undefined;
  private readonly timers = new Map<bigint, ReturnType<typeof setTimeout>>();

  constructor(clients: EngineProtoClients) {
    this.clients = clients;
  }

  async applyStatus(initial: SyncStatus | undefined): Promise<SyncStatus> {
    if (!initial) {
      throw new Error("Missing SyncStatus");
    }
    this.recordWorkflow(initial);
    let latest = initial;
    let queue: readonly HostEffect[] = initial.effects;
    while (queue.length > 0) {
      const nextQueue: HostEffect[] = [];
      for (const effect of queue) {
        const next = await this.executeEffect(effect);
        if (next) {
          this.recordWorkflow(next);
          latest = next;
          nextQueue.push(...next.effects);
        }
      }
      queue = nextQueue;
    }
    return latest;
  }

  private recordWorkflow(status: SyncStatus): void {
    if (status.lastWorkflowResult) {
      this.observedWorkflows.push(status.lastWorkflowResult);
    }
  }

  private async executeEffect(
    effect: HostEffect,
  ): Promise<SyncStatus | undefined> {
    switch (effect.effect.case) {
      case "sendHttp":
        return this.runHttp(effect.effect.value);
      case "connectWebSocket":
        return this.openWs(effect.effect.value.url);
      case "sendWebSocket": {
        const frame = effect.effect.value.frame;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          if (frame.case === "text") {
            this.ws.send(frame.value);
          } else if (frame.case === "binary") {
            this.ws.send(frame.value.slice());
          }
        }
        return undefined;
      }
      case "closeWebSocket": {
        const hadWs = this.ws !== undefined;
        this.ws?.close(1000);
        this.ws = undefined;
        return hadWs
          ? this.clients.sync.syncOnWsClose({ code: 1000 }).status
          : undefined;
      }
      case "scheduleTimer": {
        const { delayMs, timerId } = effect.effect.value;
        const prev = this.timers.get(timerId);
        if (prev) clearTimeout(prev);
        const handle = setTimeout(() => {
          this.timers.delete(timerId);
          void this.applyStatus(
            this.clients.sync.syncOnTimer({ timerId }).status,
          );
        }, Number(delayMs));
        this.timers.set(timerId, handle);
        return undefined;
      }
      case "cancelTimer": {
        const handle = this.timers.get(effect.effect.value.timerId);
        if (handle) {
          clearTimeout(handle);
          this.timers.delete(effect.effect.value.timerId);
        }
        return undefined;
      }
      case "invalidateSlices":
        for (const key of effect.effect.value.sliceKeys) {
          this.invalidatedSlices.add(key);
        }
        return undefined;
      default:
        return undefined;
    }
  }

  private async runHttp(req: SendHttpEffect): Promise<SyncStatus | undefined> {
    const headers = new Headers();
    for (const h of req.headers) {
      headers.append(h.name, h.value);
    }
    try {
      const init: RequestInit = {
        headers,
        method: httpMethodName(req.method),
        redirect: "manual",
      };
      if (req.body !== undefined) {
        init.body = req.body.slice();
      }
      const res = await fetch(req.url, init);
      const body = new Uint8Array(await res.arrayBuffer());
      const respHeaders: { name: string; value: string }[] = [];
      res.headers.forEach((value, name) => {
        respHeaders.push({ name, value });
      });
      return this.clients.sync.syncDeliverHttpResponse({
        body,
        headers: respHeaders,
        requestId: req.requestId,
        status: res.status,
      }).status;
    } catch (error) {
      return this.clients.sync.syncDeliverHttpError({
        message: error instanceof Error ? error.message : String(error),
        requestId: req.requestId,
        responseRejected: false,
      }).status;
    }
  }

  private openWs(url: string): Promise<SyncStatus | undefined> {
    this.ws?.close(1000);
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      this.ws = socket;
      let opened = false;
      socket.addEventListener("open", () => {
        opened = true;
        resolve(this.clients.sync.syncOnWsOpen({}).status);
      });
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          void this.applyStatus(
            this.clients.sync.syncOnWsFrame({ text: event.data }).status,
          );
        }
      });
      socket.addEventListener("close", (event) => {
        if (this.ws === socket) {
          this.ws = undefined;
          void this.applyStatus(
            this.clients.sync.syncOnWsClose({ code: event.code }).status,
          );
        }
      });
      socket.addEventListener("error", () => {
        if (!opened) {
          reject(new Error("WebSocket connection failed"));
        }
      });
    });
  }

  async waitForWorkflow(index: number): Promise<SyncWorkflowResult> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const wf = this.observedWorkflows[index];
      if (wf) return wf;
      await Bun.sleep(15);
    }
    throw new Error(`Timed out waiting for workflow result at index ${index}`);
  }

  async waitForRealtimeReady(): Promise<SyncStatus> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const status = this.clients.sync.getSyncStatus({}).status;
      if (
        status &&
        status.realtimeState === RealtimeState.ACKNOWLEDGED &&
        status.treeReady
      ) {
        return status;
      }
      await Bun.sleep(15);
    }
    const status = this.clients.sync.getSyncStatus({}).status;
    throw new Error(
      `Timed out waiting for realtime WebSocket acknowledgment (state=${String(status?.realtimeState)}, treeReady=${String(status?.treeReady)})`,
    );
  }

  dispose(): void {
    for (const handle of this.timers.values()) {
      clearTimeout(handle);
    }
    this.timers.clear();
    this.ws?.close(1000);
    this.ws = undefined;
  }
}

function parseWorkflowResult(wf: SyncWorkflowResult): {
  readonly data: Record<string, unknown>;
  readonly requestId: bigint;
} {
  if (wf.result.case !== "remoteWorkflow") {
    throw new Error(
      `Expected remoteWorkflow result, got ${String(wf.result.case)}`,
    );
  }
  const res = wf.result.value;
  expect(res.ok).toBe(true);
  const parsed: unknown = JSON.parse(res.dataJson ?? "{}");
  if (!isRecord(parsed)) {
    throw new Error("Expected workflow JSON object");
  }
  return { data: parsed, requestId: res.requestId ?? 0n };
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
      const driver = new TsBlackBoxSyncDriver(clients);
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
        const loginIdx = driver.observedWorkflows.length;
        await driver.applyStatus(
          clients.remote.remoteAuthWorkflow({
            claimToken,
            installSession: true,
            operation: RemoteAuthWorkflowOperation.LOGIN,
            signingPublicKey: alice.signingPk,
            signingSecretKey: alice.signingSk,
            userId: alice.userId,
          }).status,
        );
        const loginOut = parseWorkflowResult(
          await driver.waitForWorkflow(loginIdx),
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

        const dsIdx = driver.observedWorkflows.length;
        await driver.applyStatus(
          clients.remote.remoteAuthWorkflow({
            operation: RemoteAuthWorkflowOperation.DEVICE_STATE_READ,
            recoveryPublicKey: alice.rootRecoveryPk,
            selfPinRoot: true,
            signingPublicKey: alice.rootSigningPk,
            userId: alice.userId,
          }).status,
        );
        parseWorkflowResult(await driver.waitForWorkflow(dsIdx));

        const devIdx = driver.observedWorkflows.length;
        await driver.applyStatus(
          clients.remote.remoteAuthWorkflow({
            operation: RemoteAuthWorkflowOperation.LIST_DEVICES,
            recoveryPublicKey: alice.rootRecoveryPk,
            signingPublicKey: alice.rootSigningPk,
            unwrapSecretKey: alice.encSk,
            userId: alice.userId,
          }).status,
        );
        const devOut = parseWorkflowResult(
          await driver.waitForWorkflow(devIdx),
        );
        const listedDevices = getProp(devOut.data, "devices");
        expect(Array.isArray(listedDevices) && listedDevices.length >= 2).toBe(
          true,
        );

        const orgsIdx = driver.observedWorkflows.length;
        await driver.applyStatus(
          clients.remote.remoteOrgWorkflow({
            operation: RemoteOrgWorkflowOperation.LIST_USER_ORGANIZATIONS,
          }).status,
        );
        const orgsOut = parseWorkflowResult(
          await driver.waitForWorkflow(orgsIdx),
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

        const rmIdx = driver.observedWorkflows.length;
        await driver.applyStatus(
          clients.remote.remoteOrgWorkflow({
            operation: RemoteOrgWorkflowOperation.SYNC_READ_MODEL,
            organizationId: alice.organizationId,
            requesterUserId: alice.userId,
          }).status,
        );
        parseWorkflowResult(await driver.waitForWorkflow(rmIdx));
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
  );
});
