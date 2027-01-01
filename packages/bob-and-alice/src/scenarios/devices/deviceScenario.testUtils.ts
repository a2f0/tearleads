import { expect } from "bun:test";
import { parseArtifactSigner, unwrapDek } from "@tearleads/crypto";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import {
  isPrincipalPolicyBundleResponse,
  isQueryContainerWriterProjectionsWireResponse,
  isUserDeviceChainResponse,
  type PrincipalPolicyBundleResponse,
  type UserDeviceChainResponse,
} from "@tearleads/validators/response";
import type { Device } from "../../harness/device";
import { readText } from "../../harness/documentReads";
import { until } from "../../harness/until";
import type { SharedDocument, User, World } from "../../harness/world";

export async function currentSession(device: Device) {
  const sessions = await device.sdk.session.listSessions();
  const current = sessions.find((session) => session.isCurrent);
  if (!current) throw new Error("the device has no current session");
  return current;
}

export async function currentDeviceId(device: Device): Promise<string | null> {
  return (await currentSession(device)).deviceId;
}

export async function requireCurrentDeviceId(device: Device): Promise<string> {
  const deviceId = await currentDeviceId(device);
  if (!deviceId) {
    throw new Error(`expected enrolled device id for ${device.label}`);
  }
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

async function fetchAuthedJson(
  device: Device,
  path: string,
  init?: { readonly body?: unknown; readonly method?: string },
): Promise<unknown> {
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
  return res.json();
}

export async function fetchPrincipalPolicyBundle(
  device: Device,
  principalType: "group" | "organization",
  principalId: string,
  query = "",
): Promise<PrincipalPolicyBundleResponse> {
  const body = await fetchAuthedJson(
    device,
    `/principals/${principalType}/${principalId}/policy${query}`,
  );
  if (!isPrincipalPolicyBundleResponse(body)) {
    throw new Error(
      `unexpected ${principalType} policy response for ${principalId}`,
    );
  }
  return body;
}

export async function fetchUserDeviceChain(
  device: Device,
  userId: string,
  query = "",
): Promise<UserDeviceChainResponse> {
  const body = await fetchAuthedJson(
    device,
    `/auth/device-states/${userId}${query}`,
  );
  if (!isUserDeviceChainResponse(body)) {
    throw new Error(`unexpected device chain response for ${userId}`);
  }
  return body;
}

function readStringField(record: Record<string, unknown>, key: string): string {
  const value = Reflect.get(record, key);
  if (typeof value !== "string") {
    throw new Error(`expected string field '${key}'`);
  }
  return value;
}

export async function fetchLatestContainerKek(
  device: Device,
  containerId: string,
): Promise<{
  readonly keyEpoch: { readonly id: string; readonly keyEpoch: number };
  readonly wraps: readonly {
    readonly kemCipherText: string;
    readonly recipientId: string;
    readonly recipientKeyEpochId: string;
    readonly recipientKeyFingerprint: string;
    readonly recipientKind: string;
    readonly wrappedKey: string;
  }[];
}> {
  const body = await fetchAuthedJson(
    device,
    "/containers/writer-projections/query",
    {
      body: { containerIds: [containerId] },
      method: "POST",
    },
  );
  if (!isQueryContainerWriterProjectionsWireResponse(body)) {
    throw new Error(
      `unexpected container writer-projection response for ${containerId}`,
    );
  }
  const first = body.results[0];
  const latest =
    first && "projection" in first
      ? first.projection.containerKeks.at(-1)
      : undefined;
  if (!latest || !("wraps" in latest)) {
    throw new Error(`missing container KEK for ${containerId}`);
  }
  const wraps = latest.wraps.map((entry) => {
    if (!isPlainObject(entry)) throw new Error("expected KEK wrap object");
    return {
      kemCipherText: readStringField(entry, "kemCipherText"),
      recipientId: readStringField(entry, "recipientId"),
      recipientKeyEpochId: readStringField(entry, "recipientKeyEpochId"),
      recipientKeyFingerprint: readStringField(
        entry,
        "recipientKeyFingerprint",
      ),
      recipientKind: readStringField(entry, "recipientKind"),
      wrappedKey: readStringField(entry, "wrappedKey"),
    };
  });
  return {
    keyEpoch: {
      id: latest.containerKeyEpochId,
      keyEpoch: latest.containerKeyEpoch,
    },
    wraps,
  };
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
  const policyBundle = await fetchPrincipalPolicyBundle(
    device,
    principalType,
    principalId,
    "?afterVersion=0",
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
