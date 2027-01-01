import { expect } from "bun:test";
import { parseArtifactSigner, unwrapDek } from "@tearleads/crypto";
import type { Device } from "../../harness/device";
import { readText } from "../../harness/documentReads";
import { until } from "../../harness/until";
import type { SharedDocument, User, World } from "../../harness/world";

export function base64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

export async function currentSession(device: Device) {
  const sessions = await device.sdk.session.listSessions();
  const current = sessions.find((session) => session.isCurrent);
  if (!current) throw new Error("the device has no current session");
  return current;
}

export async function currentDeviceId(device: Device): Promise<string | null> {
  const sessions = await device.sdk.session.listSessions();
  return sessions.find((session) => session.isCurrent)?.deviceId ?? null;
}

export async function requireCurrentDeviceId(
  device: Device,
  label = device.label,
): Promise<string> {
  const deviceId = await currentDeviceId(device);
  if (!deviceId) throw new Error(`expected enrolled device id for ${label}`);
  return deviceId;
}

export async function enrollAdditionalDevice(
  world: World,
  user: User,
  options?: { readonly persistent?: boolean },
): Promise<{ readonly device: Device; readonly deviceId: string }> {
  const device = await world.restartDevice(
    user,
    await world.newDevice(user, options),
  );
  const deviceId = await requireCurrentDeviceId(device);
  return { device, deviceId };
}

export async function fetchAuthedJson<T>(
  device: Device,
  path: string,
  init?: { readonly body?: unknown; readonly method?: string },
): Promise<T> {
  const hasBody = init?.body !== undefined;
  const res = await fetch(`${device.apiOrigin}${path}`, {
    ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
    headers: {
      authorization: `Bearer ${device.sdk.session.authToken}`,
      ...(hasBody ? { "content-type": "application/json" } : {}),
    },
    ...(init?.method ? { method: init.method } : {}),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

export interface ContainerProjectionKekWrap {
  readonly kemCipherText: string;
  readonly recipientId: string;
  readonly recipientKeyEpochId: string;
  readonly recipientKeyFingerprint: string;
  readonly recipientKind: string;
  readonly wrappedKey: string;
}

export interface ContainerProjectionKek {
  readonly keyEpoch: {
    readonly id: string;
    readonly keyEpoch: number;
  };
  readonly wraps: readonly ContainerProjectionKekWrap[];
}

export async function fetchLatestContainerKek(
  device: Device,
  containerId: string,
): Promise<ContainerProjectionKek> {
  const body = await fetchAuthedJson<{
    results: Array<{
      projection?: {
        containerKeks: ContainerProjectionKek[];
      };
    }>;
  }>(device, "/containers/writer-projections/query", {
    body: { containerIds: [containerId] },
    method: "POST",
  });
  const latest = body.results[0]?.projection?.containerKeks.at(-1);
  if (!latest) throw new Error(`missing container KEK for ${containerId}`);
  return latest;
}

export async function expectOnlySecretKeyUnwraps(
  entries: readonly {
    readonly keyFingerprint: string;
    readonly kemCipherText: Uint8Array;
    readonly wrappedKey: Uint8Array;
  }[],
  allowedSecretKey: Uint8Array,
  rejectedSecretKeys: readonly Uint8Array[],
): Promise<void> {
  await expect(
    unwrapDek([...entries], allowedSecretKey),
  ).resolves.toBeInstanceOf(Uint8Array);
  for (const rejectedKey of rejectedSecretKeys) {
    await expect(unwrapDek([...entries], rejectedKey)).rejects.toThrow();
  }
}

export async function expectDeviceReadsText(
  device: Device,
  world: World,
  document: SharedDocument,
  expectedText: string,
  label: string,
): Promise<void> {
  await until(
    async () =>
      (await readText(device, world.documentRef(document))) === expectedText,
    label,
  );
}

export function expectSeedlessIdentity(device: Device): void {
  expect(device.sdk.identity.seedPhrase).toBeNull();
  expect(device.sdk.identity.signingKeyPair).toBeNull();
  expect(device.sdk.identity.encapsulationKeyPair).toBeNull();
  expect(device.sdk.identity.rootIdentity).not.toBeNull();
}

export async function expectDeviceSignedPrincipalPolicy(
  device: Device,
  principalType: "group" | "organization",
  principalId: string,
): Promise<void> {
  const policyBundle = await fetchAuthedJson<{
    currentState: { signerDeviceId: string };
  }>(
    device,
    `/principals/${principalType}/${principalId}/policy?afterVersion=0`,
  );
  expect(
    parseArtifactSigner(policyBundle.currentState.signerDeviceId).kind,
  ).toBe("device");
}

/** Waits until the device is idle and stops making HTTP requests for `quietMs`. */
export async function settleQuiet(
  device: Device,
  quietMs = 200,
): Promise<void> {
  await device.idle();
  let lastCount = device.transport.history.length;
  let quietSince = Date.now();
  await until(async () => {
    await device.idle();
    const count = device.transport.history.length;
    if (count !== lastCount) {
      lastCount = count;
      quietSince = Date.now();
      return false;
    }
    return Date.now() - quietSince >= quietMs;
  }, `${device.label} quiet window`);
}

/** Opens device-first over an existing database and acknowledges realtime. */
export async function startAcknowledgedDeviceFirst(device: Device) {
  const handle = await device.openDeviceFirst();
  device.sdk.events.setConnected(true);
  handle.view.updateRuntime(device.sdk.containerContents.workflowRuntime());
  return handle;
}

export async function localDocumentText(
  device: Device,
  documentId: string,
): Promise<string | null> {
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) return null;
  const store = device.sdk.documents.open(
    { documentId, localId },
    { createIfMissing: false, remoteSyncMode: "on-demand" },
  );
  if (!(await store.ensureInitialized())) return null;
  return store.getSnapshot().text;
}
