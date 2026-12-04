import { userDeviceStates, users } from "@tearleads/api-shared/schema";
import {
  bytesToHex,
  generateChallenge,
  toFingerprint,
  verifyDevicePairingRequest,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type {
  CompleteDevicePairingRequest,
  CreateDevicePairingRequest,
} from "@tearleads/validators/request";
import type {
  CancelDevicePairingResponse,
  CompleteDevicePairingResponse,
  CreateDevicePairingResponse,
  DevicePairingStatusResponse,
  GetDevicePairingResponse,
} from "@tearleads/validators/response";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ApiServiceRuntime } from "../runtime";

const TEXT_ENCODER = new TextEncoder();

const DEVICE_PAIRING_TTL_SECONDS = 300;
const DEVICE_PAIRING_COMPLETED_GRACE_SECONDS = 60;
const DEVICE_PAIRING_RATE_LIMIT_WINDOW_SECONDS = 60;
export const DEVICE_PAIRING_RATE_LIMIT_MAX_REQUESTS = 30;

const PENDING_KEY_PREFIX = "device-pairing:pending:";
const STATUS_KEY_PREFIX = "device-pairing:status:";
const RATE_LIMIT_KEY_PREFIX = "device-pairing:rate:";

export type DevicePairingErrorStatus = 400 | 403 | 404 | 409 | 429;

export class DevicePairingError extends Error {
  constructor(
    readonly status: DevicePairingErrorStatus,
    message: string,
  ) {
    super(message);
  }
}

const StoredPendingPairingSchema = z.object({
  deviceId: z.string(),
  encapsulationPublicKey: z.string(),
  expiresAt: z.string(),
  selfSignature: z.string(),
  signingPublicKey: z.string(),
  statusTokenHash: z.string(),
});

const StoredPendingStatusSchema = z.object({
  expiresAt: z.string(),
  status: z.literal("pending"),
  statusTokenHash: z.string(),
});

const StoredCompletedStatusSchema = z.object({
  approvalTag: z.string(),
  expiresAt: z.string(),
  headStateHash: z.string(),
  rootRecoveryPublicKey: z.string(),
  rootSigningPublicKey: z.string(),
  status: z.literal("completed"),
  statusTokenHash: z.string(),
  userId: z.string(),
});

const StoredPairingStatusSchema = z.union([
  StoredPendingStatusSchema,
  StoredCompletedStatusSchema,
]);

type StoredPendingPairing = z.infer<typeof StoredPendingPairingSchema>;
type StoredPairingStatus = z.infer<typeof StoredPairingStatusSchema>;

async function hashStatusToken(statusToken: string): Promise<string> {
  return toFingerprint(TEXT_ENCODER.encode(statusToken));
}

function constantTimeStringEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

function isExpired(expiresAt: string, nowMs: number): boolean {
  const parsed = Date.parse(expiresAt);
  return !Number.isFinite(parsed) || parsed <= nowMs;
}

function parseStoredPending(raw: string | null): StoredPendingPairing | null {
  if (!raw) return null;
  try {
    const parsed = StoredPendingPairingSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseStoredStatus(raw: string | null): StoredPairingStatus | null {
  if (!raw) return null;
  try {
    const parsed = StoredPairingStatusSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const rateLimitQueues = new Map<string, Promise<void>>();

async function serializeRateLimitBucket<T>(
  bucket: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = rateLimitQueues.get(bucket) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  rateLimitQueues.set(bucket, chained);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (rateLimitQueues.get(bucket) === chained) {
      rateLimitQueues.delete(bucket);
    }
  }
}

async function enforcePairingCreateRateLimit(
  runtime: ApiServiceRuntime,
  clientIp: string | null,
): Promise<void> {
  // Always apply a rate-limit bucket (fail closed even if edge/socket IP is absent).
  const bucket = clientIp ?? "unattributed";
  await serializeRateLimitBucket(bucket, async () => {
    const key = `${RATE_LIMIT_KEY_PREFIX}${bucket}`;
    const nowMs = Date.now();
    const windowMs = DEVICE_PAIRING_RATE_LIMIT_WINDOW_SECONDS * 1000;
    const raw = await runtime.keyValueStore.get(key);
    let count = 0;
    let resetAtMs = nowMs + windowMs;
    if (raw) {
      try {
        const parsed = z
          .object({ count: z.number(), resetAtMs: z.number() })
          .safeParse(JSON.parse(raw));
        if (parsed.success && parsed.data.resetAtMs > nowMs) {
          count = parsed.data.count;
          resetAtMs = parsed.data.resetAtMs;
        }
      } catch {
        // Malformed bucket resets cleanly.
      }
    }
    if (count >= DEVICE_PAIRING_RATE_LIMIT_MAX_REQUESTS) {
      throw new DevicePairingError(
        429,
        "Too many device pairing requests; try again shortly",
      );
    }
    const ttlSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
    await runtime.keyValueStore.set(
      key,
      JSON.stringify({ count: count + 1, resetAtMs }),
      ttlSeconds,
    );
  });
}

/** Opens a short-lived pairing rendezvous for a new device's self-signed keys. */
export async function createDevicePairing(
  runtime: ApiServiceRuntime,
  input: CreateDevicePairingRequest,
  clientIp: string | null,
): Promise<CreateDevicePairingResponse> {
  await enforcePairingCreateRateLimit(runtime, clientIp);

  if (
    !verifyDevicePairingRequest({
      deviceId: input.deviceId,
      encapsulationPublicKey: input.encapsulationPublicKey,
      selfSignature: input.selfSignature,
      signingPublicKey: input.signingPublicKey,
    })
  ) {
    throw new DevicePairingError(400, "Invalid device pairing self-signature");
  }

  const pairingId = bytesToHex(generateChallenge(16));
  const statusToken = bytesToHex(generateChallenge(32));
  const statusTokenHash = await hashStatusToken(statusToken);
  const expiresAt = new Date(
    Date.now() + DEVICE_PAIRING_TTL_SECONDS * 1000,
  ).toISOString();

  const pendingRecord: StoredPendingPairing = {
    deviceId: input.deviceId,
    encapsulationPublicKey: input.encapsulationPublicKey,
    expiresAt,
    selfSignature: input.selfSignature,
    signingPublicKey: input.signingPublicKey,
    statusTokenHash,
  };
  const statusRecord: StoredPairingStatus = {
    expiresAt,
    status: "pending",
    statusTokenHash,
  };

  await runtime.keyValueStore.set(
    `${PENDING_KEY_PREFIX}${pairingId}`,
    JSON.stringify(pendingRecord),
    DEVICE_PAIRING_TTL_SECONDS,
  );
  await runtime.keyValueStore.set(
    `${STATUS_KEY_PREFIX}${pairingId}`,
    JSON.stringify(statusRecord),
    DEVICE_PAIRING_TTL_SECONDS,
  );

  return { expiresAt, pairingId, statusToken };
}

/** Reads a pending pairing rendezvous for an authenticated approving device. */
export async function getDevicePairing(
  runtime: ApiServiceRuntime,
  pairingId: string,
): Promise<GetDevicePairingResponse> {
  const pending = parseStoredPending(
    await runtime.keyValueStore.get(`${PENDING_KEY_PREFIX}${pairingId}`),
  );
  if (!pending || isExpired(pending.expiresAt, Date.now())) {
    throw new DevicePairingError(404, "Pairing session not found or expired");
  }
  return {
    deviceId: pending.deviceId,
    encapsulationPublicKey: pending.encapsulationPublicKey,
    expiresAt: pending.expiresAt,
    pairingId,
    selfSignature: pending.selfSignature,
    signingPublicKey: pending.signingPublicKey,
  };
}

async function verifyApproverAccountAndDeviceCommit(
  runtime: ApiServiceRuntime,
  callerUserId: string,
  body: CompleteDevicePairingRequest,
  pending: StoredPendingPairing,
): Promise<void> {
  const [user] = await runtime.db
    .select({
      encapsulationPublicKey: users.encapsulationPublicKey,
      signingPublicKey: users.signingPublicKey,
    })
    .from(users)
    .where(eq(users.id, callerUserId))
    .limit(1);
  if (
    !user ||
    user.signingPublicKey !== body.rootSigningPublicKey ||
    user.encapsulationPublicKey !== body.rootRecoveryPublicKey
  ) {
    throw new DevicePairingError(400, "Root public keys do not match account");
  }

  const [headRow] = await runtime.db
    .select({
      state: userDeviceStates.state,
      stateHash: userDeviceStates.stateHash,
    })
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, callerUserId))
    .orderBy(desc(userDeviceStates.version))
    .limit(1);
  if (!headRow || headRow.stateHash !== body.headStateHash) {
    throw new DevicePairingError(
      409,
      "Committed device state head does not match the current head",
    );
  }

  const [signingKeyFingerprint, encapsulationKeyFingerprint] =
    await Promise.all([
      toFingerprint(base64ToBytes(pending.signingPublicKey)),
      toFingerprint(base64ToBytes(pending.encapsulationPublicKey)),
    ]);
  const enrolled = headRow.state.devices.some(
    (device) =>
      device.deviceId === pending.deviceId &&
      device.signingKeyFingerprint === signingKeyFingerprint &&
      device.encapsulationKeyFingerprint === encapsulationKeyFingerprint,
  );
  if (!enrolled) {
    throw new DevicePairingError(
      409,
      "Committed device state head does not include the paired device",
    );
  }
}

/**
 * Atomically consumes a pending rendezvous and stores the authenticated
 * approval payload for the initiating new device to fetch.
 */
export async function completeDevicePairing(
  runtime: ApiServiceRuntime,
  callerUserId: string,
  pairingId: string,
  body: CompleteDevicePairingRequest,
): Promise<CompleteDevicePairingResponse> {
  if (body.userId !== callerUserId) {
    throw new DevicePairingError(
      403,
      "Cannot complete pairing for another user",
    );
  }

  const pendingKey = `${PENDING_KEY_PREFIX}${pairingId}`;
  const preview = parseStoredPending(
    await runtime.keyValueStore.get(pendingKey),
  );
  if (!preview || isExpired(preview.expiresAt, Date.now())) {
    throw new DevicePairingError(404, "Pairing session not found or expired");
  }

  await verifyApproverAccountAndDeviceCommit(
    runtime,
    callerUserId,
    body,
    preview,
  );

  // Atomic GETDEL enforces single-use completion even under concurrent approves.
  const consumed = parseStoredPending(
    await runtime.keyValueStore.getdel(pendingKey),
  );
  const nowMs = Date.now();
  if (!consumed || isExpired(consumed.expiresAt, nowMs)) {
    throw new DevicePairingError(409, "Pairing session was already completed");
  }

  const remainingTtlSeconds = Math.max(
    DEVICE_PAIRING_COMPLETED_GRACE_SECONDS,
    Math.ceil((Date.parse(consumed.expiresAt) - nowMs) / 1000),
  );
  const completedExpiresAt = new Date(
    nowMs + remainingTtlSeconds * 1000,
  ).toISOString();
  const completedRecord: StoredPairingStatus = {
    approvalTag: body.approvalTag,
    expiresAt: completedExpiresAt,
    headStateHash: body.headStateHash,
    rootRecoveryPublicKey: body.rootRecoveryPublicKey,
    rootSigningPublicKey: body.rootSigningPublicKey,
    status: "completed",
    statusTokenHash: consumed.statusTokenHash,
    userId: body.userId,
  };
  await runtime.keyValueStore.set(
    `${STATUS_KEY_PREFIX}${pairingId}`,
    JSON.stringify(completedRecord),
    remainingTtlSeconds,
  );

  return { pairingId, status: "completed" };
}

/** Reads pairing status for the initiating device holding `statusToken`. */
export async function getDevicePairingStatus(
  runtime: ApiServiceRuntime,
  pairingId: string,
  statusToken: string,
): Promise<DevicePairingStatusResponse> {
  const statusRecord = parseStoredStatus(
    await runtime.keyValueStore.get(`${STATUS_KEY_PREFIX}${pairingId}`),
  );
  const tokenHash = await hashStatusToken(statusToken);
  if (
    !statusRecord ||
    isExpired(statusRecord.expiresAt, Date.now()) ||
    !constantTimeStringEqual(tokenHash, statusRecord.statusTokenHash)
  ) {
    throw new DevicePairingError(404, "Pairing session not found");
  }

  if (statusRecord.status === "pending") {
    return {
      expiresAt: statusRecord.expiresAt,
      pairingId,
      status: "pending",
    };
  }

  return {
    approvalTag: statusRecord.approvalTag,
    expiresAt: statusRecord.expiresAt,
    headStateHash: statusRecord.headStateHash,
    pairingId,
    rootRecoveryPublicKey: statusRecord.rootRecoveryPublicKey,
    rootSigningPublicKey: statusRecord.rootSigningPublicKey,
    status: "completed",
    userId: statusRecord.userId,
  };
}

/** Cancels and deletes a pairing rendezvous for the `statusToken` holder. */
export async function cancelDevicePairing(
  runtime: ApiServiceRuntime,
  pairingId: string,
  statusToken: string,
): Promise<CancelDevicePairingResponse> {
  const statusRecord = parseStoredStatus(
    await runtime.keyValueStore.get(`${STATUS_KEY_PREFIX}${pairingId}`),
  );
  const tokenHash = await hashStatusToken(statusToken);
  if (
    !statusRecord ||
    !constantTimeStringEqual(tokenHash, statusRecord.statusTokenHash)
  ) {
    throw new DevicePairingError(404, "Pairing session not found");
  }

  await Promise.all([
    runtime.keyValueStore.del(`${PENDING_KEY_PREFIX}${pairingId}`),
    runtime.keyValueStore.del(`${STATUS_KEY_PREFIX}${pairingId}`),
  ]);
  return { cancelled: true };
}
