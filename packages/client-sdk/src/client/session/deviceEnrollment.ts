import type { ApiClient } from "@tearleads/api-client";
import {
  assertUserDeviceChainExtendsCheckpoint,
  authorUserDeviceState,
  createUserKeyEpochSecret,
  type EncapsulationKeyPair,
  generateUserDeviceKeys,
  KeyingVerificationError,
  recoverUserKeyEpochSecrets,
  type SigningKeyPair,
  type UserDeviceChainProgress,
  type UserDeviceStateLink,
  type UserRootIdentity,
  userDeviceStateCheckpoint,
  verifyUserDeviceChain,
  verifyUserDeviceHeadArtifacts,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import {
  type HeldUserDeviceEnrollment,
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
  type UserDeviceEnrollment,
  UserDeviceEnrollmentConflictError,
} from "../../data/trustedUserIdentity";

/**
 * Enrolls this install in the signed-in user's device chain (#3503).
 *
 * Each install has its own random device keys, kept only in its local
 * database. Enrollment makes the chain name them: it writes the chain's
 * genesis for a user who has none, adds this install to an existing chain, or,
 * for an install the chain already names, verifies the chain and unwraps the
 * key epochs. The root identity signs the first two; it is in memory at login
 * today, and a later stage of #3503 replaces that with pairing.
 *
 * Nothing consults the chain yet, so a failed enrollment costs nothing but the
 * next login's retry. An install the chain has removed erases what it held and
 * is not enrolled again: that would undo a revocation.
 *
 * A sign-in waits for enrollment, which a normal sign-in pays for with two
 * reads. Later stages sign in with the device key, so enrollment has to be
 * settled before the session is used; the read is bounded and every failure
 * ends as an outcome the sign-in ignores.
 */
type DeviceEnrollmentApi = Pick<
  ApiClient,
  | "commitUserDeviceStateResult"
  | "getUserDeviceChainResult"
  | "getUserDeviceKeysResult"
>;

export interface DeviceEnrollmentInput {
  readonly api: DeviceEnrollmentApi;
  readonly execSql: ExecSql;
  readonly identityTrustDomain: string;
  readonly userId: string;
  readonly rootSigningKeyPair: SigningKeyPair;
  readonly rootRecoveryKeyPair: EncapsulationKeyPair;
  /** False once the sign-in this enrollment belongs to has ended. */
  readonly isCurrent: () => boolean;
  /** How long enrollment may hold a sign-in; defaults to 15 seconds. */
  readonly timeoutMs?: number | undefined;
  /** Internal callback receiving the unwrapped epoch secrets once enrolled. */
  readonly onEnrolledKeyEpochSecrets?:
    | ((keyEpochSecrets: readonly Uint8Array[]) => void)
    | undefined;
  /** Internal callback fired when a non-self device removal commits. */
  readonly onOtherDeviceRemovalCommitted?:
    | ((input: {
        readonly keyEpochSecrets: readonly Uint8Array[] | null;
        readonly nextKeyEpoch: number;
      }) => void)
    | undefined;
}

export type DeviceEnrollmentOutcome =
  | { readonly status: "enrolled"; readonly deviceId: string }
  | { readonly status: "removed"; readonly deviceId: string }
  | { readonly status: "superseded" }
  | { readonly status: "unavailable"; readonly reason: string };

/** Commits lost to another install are re-read and retried this many times. */
const MAX_ATTEMPTS = 3;
/** A chain is at most 8192 states, served 64 to a page. */
const MAX_CHAIN_PAGES = 256;
const SUPERSEDED = { status: "superseded" } as const;
/**
 * A conflict, a missing chain, and an unreachable server are all expected
 * here, so none of them is reported through the client's error hook.
 */
const QUIET = { reportErrors: false } as const;
/**
 * A sign-in waits for enrollment, so enrollment has a deadline: past it the
 * requests are aborted, nothing more is stored, and the outcome is
 * `unavailable`, as for an unreachable server.
 */
const DEVICE_ENROLLMENT_TIMEOUT_MS = 15_000;

export class Unavailable extends Error {}

/** The caller's input with the deadline applied to it. */
export interface Deadlined extends DeviceEnrollmentInput {
  readonly request: {
    readonly reportErrors: false;
    readonly signal: AbortSignal;
  };
}

type Step =
  | { readonly kind: "done"; readonly outcome: DeviceEnrollmentOutcome }
  | {
      readonly kind: "retry";
      readonly stored: HeldUserDeviceEnrollment | null;
    };

/**
 * Appends one served page and reports whether the chain has reached its
 * head. A page must continue exactly where the last one stopped.
 */
function appendPage(
  links: UserDeviceStateLink[],
  page: {
    readonly head: { readonly version: number } | null;
    readonly links: readonly UserDeviceStateLink[];
  },
): boolean {
  if (!page.head) {
    if (links.length > 0 || page.links.length > 0) {
      throw new Unavailable("the served device chain has links and no head");
    }
    return true;
  }
  page.links.forEach((link, index) => {
    if (link.state.version !== links.length + index + 1) {
      throw new Unavailable("the served device chain page is out of order");
    }
  });
  links.push(...page.links);
  if (links.length >= page.head.version) return true;
  if (page.links.length === 0) {
    throw new Unavailable("the served device chain does not reach its head");
  }
  return false;
}

/**
 * Reads the whole chain and verifies it. The read is bounded, so a server
 * cannot keep a sign-in reading.
 */
export async function readChain(
  input: Deadlined,
  identity: UserRootIdentity,
): Promise<UserDeviceChainProgress | null> {
  const links: UserDeviceStateLink[] = [];
  for (let pages = 0; ; pages += 1) {
    if (pages >= MAX_CHAIN_PAGES) {
      throw new Unavailable("the served device chain does not reach its head");
    }
    const page = await input.api.getUserDeviceChainResult(
      input.userId,
      links.length,
      input.request,
    );
    if (!page.ok) throw new Unavailable(page.message);
    if (!input.isCurrent()) throw new Unavailable("the sign-in ended");
    if (appendPage(links, page.data)) break;
  }
  if (links.length === 0) return null;
  const verified = await verifyUserDeviceChain({ identity, links });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

/**
 * The head's envelopes and keyring, checked against the verified chain, or
 * null when the chain moved between the two reads and must be read again.
 */
export async function readVerifiedHead(
  input: Deadlined,
  progress: UserDeviceChainProgress,
) {
  const keys = await input.api.getUserDeviceKeysResult(input.request);
  if (!keys.ok) throw new Unavailable(keys.message);
  if (keys.data.head.stateHash !== progress.stateHashes.at(-1)) return null;
  const verified = await verifyUserDeviceHeadArtifacts({
    progress,
    keyEnvelopes: keys.data.keyEnvelopes,
    sealedUserKeyring: keys.data.sealedUserKeyring,
  });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

interface Enrolling {
  readonly input: Deadlined;
  readonly identity: UserRootIdentity;
  readonly scope: {
    readonly identityTrustDomain: string;
    readonly userId: string;
  };
}

function assertCurrent(context: Enrolling): void {
  if (!context.input.isCurrent()) throw new Unavailable("the sign-in ended");
}

function save(context: Enrolling, enrollment: UserDeviceEnrollment) {
  return saveUserDeviceEnrollment(
    context.input.execSql,
    context.scope,
    enrollment,
    () => assertCurrent(context),
  );
}

/** The chain names this install: unwrap every key epoch with its own key. */
async function confirm(
  context: Enrolling,
  stored: HeldUserDeviceEnrollment,
  progress: UserDeviceChainProgress,
): Promise<Step> {
  const head = await readVerifiedHead(context.input, progress);
  if (!head) return { kind: "retry", stored };
  const keyEpochSecrets = await recoverUserKeyEpochSecrets({
    verified: head,
    deviceId: stored.deviceId,
    secretKey: stored.encapsulationKeyPair.secretKey,
  });
  await save(context, {
    ...stored,
    status: "enrolled",
    keyEpochSecrets,
    checkpoint: userDeviceStateCheckpoint(progress),
  });
  context.input.onEnrolledKeyEpochSecrets?.(keyEpochSecrets);
  return {
    kind: "done",
    outcome: {
      status: "enrolled",
      deviceId: stored.deviceId,
    },
  };
}

/**
 * The chain does not name this install: the root identity adds it. The device
 * keys are stored as pending before the state is sent, so a sign-in that ends
 * between the two never leaves the chain naming keys nobody holds; the next
 * sign-in finds the pending keys and either confirms or sends them again.
 */
async function add(
  context: Enrolling,
  stored: HeldUserDeviceEnrollment | null,
  progress: UserDeviceChainProgress | null,
): Promise<Step> {
  const { identity, input } = context;
  const head = progress ? await readVerifiedHead(input, progress) : null;
  if (progress && !head) return { kind: "retry", stored };
  const keyEpochSecrets = head
    ? await recoverUserKeyEpochSecrets({
        verified: head,
        deviceId: null,
        secretKey: input.rootRecoveryKeyPair.secretKey,
      })
    : (stored?.keyEpochSecrets ?? [createUserKeyEpochSecret()]);
  const device = stored ?? generateUserDeviceKeys();
  const pending: HeldUserDeviceEnrollment = {
    deviceId: device.deviceId,
    signingKeyPair: device.signingKeyPair,
    encapsulationKeyPair: device.encapsulationKeyPair,
    status: "pending",
    keyEpochSecrets,
    checkpoint: progress ? userDeviceStateCheckpoint(progress) : null,
  };
  await save(context, pending);
  const authored = await authorUserDeviceState({
    identity,
    progress,
    addDevices: [
      {
        deviceId: pending.deviceId,
        signingPublicKey: pending.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: pending.encapsulationKeyPair.publicKey,
        label: null,
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets,
    signer: {
      kind: "root",
      signingPrivateKey: input.rootSigningKeyPair.signingPrivateKey,
    },
    signedAt: new Date().toISOString(),
  });
  if (!input.isCurrent()) return { kind: "done", outcome: SUPERSEDED };
  const result = await input.api.commitUserDeviceStateResult(
    authored.bundle,
    input.request,
  );
  if (!result.ok) {
    if (result.status === 409) return { kind: "retry", stored: pending };
    throw new Unavailable(result.message);
  }
  const committed = userDeviceStateCheckpoint(authored.progress);
  if (
    result.data.head.userId !== committed.userId ||
    result.data.head.version !== committed.version ||
    result.data.head.stateHash !== committed.stateHash
  ) {
    throw new Unavailable("the server reported a head it was not sent");
  }
  await save(context, {
    ...pending,
    status: "enrolled",
    checkpoint: userDeviceStateCheckpoint(authored.progress),
  });
  context.input.onEnrolledKeyEpochSecrets?.(keyEpochSecrets);
  return {
    kind: "done",
    outcome: {
      status: "enrolled",
      deviceId: pending.deviceId,
    },
  };
}

async function attempt(
  context: Enrolling,
  stored: HeldUserDeviceEnrollment | null,
): Promise<Step> {
  const progress = await readChain(context.input, context.identity);
  if (progress) {
    assertUserDeviceChainExtendsCheckpoint(
      progress,
      stored?.checkpoint ?? null,
    );
  } else if (stored?.checkpoint) {
    // A chain this install has verified cannot have vanished.
    throw new KeyingVerificationError(
      "rollback",
      "The server no longer serves this user's device chain",
    );
  }
  const known = progress?.devices.find(
    (device) => device.deviceId === stored?.deviceId,
  );
  if (stored && known?.removedVersion === null && progress) {
    // The chain's device under this id must be the one whose keys are here.
    if (
      known.signingPublicKey !==
        bytesToBase64(stored.signingKeyPair.signingPublicKey) ||
      known.encapsulationPublicKey !==
        bytesToBase64(stored.encapsulationKeyPair.publicKey)
    ) {
      throw new KeyingVerificationError(
        "signer_mismatch",
        "The device chain names this device id under other keys",
      );
    }
    return confirm(context, stored, progress);
  }
  // Named once and no longer: removed. Erasing what the install held is the
  // point of a removal, and the marker keeps it from enrolling again.
  if (stored && (known || stored.status === "enrolled")) {
    await save(context, { status: "removed", deviceId: stored.deviceId });
    return {
      kind: "done",
      outcome: { status: "removed", deviceId: stored.deviceId },
    };
  }
  return add(context, stored, progress);
}

/** The stored enrollment, or the outcome a removed install already has. */
async function loadHeld(
  context: Enrolling,
): Promise<
  | HeldUserDeviceEnrollment
  | { readonly outcome: DeviceEnrollmentOutcome }
  | null
> {
  const stored = await loadUserDeviceEnrollment(
    context.input.execSql,
    context.scope,
  );
  return stored?.status === "removed"
    ? { outcome: { status: "removed", deviceId: stored.deviceId } }
    : stored;
}

/**
 * One attempt, reduced to what the next one starts from. A store conflict
 * means another tab or sign-in wrote the enrollment first, so the next attempt
 * starts from what is stored now.
 */
async function attemptOrReload(
  context: Enrolling,
  stored: HeldUserDeviceEnrollment | null,
): Promise<Awaited<ReturnType<typeof loadHeld>>> {
  try {
    const step = await attempt(context, stored);
    return step.kind === "done" ? { outcome: step.outcome } : step.stored;
  } catch (error) {
    if (error instanceof UserDeviceEnrollmentConflictError) {
      return loadHeld(context);
    }
    throw error;
  }
}

/**
 * Runs enrollment for one sign-in. It throws only for a chain that fails
 * verification, which the caller reports; an unreachable server or a sign-in
 * that ended is an outcome, not an error.
 */
export async function enrollUserDevice(
  caller: DeviceEnrollmentInput,
): Promise<DeviceEnrollmentOutcome> {
  const deadline = new AbortController();
  const input: Deadlined = {
    ...caller,
    // Past the deadline the work left running stores nothing further.
    isCurrent: () => !deadline.signal.aborted && caller.isCurrent(),
    request: { ...QUIET, signal: deadline.signal },
  };
  const timedOut = Promise.withResolvers<DeviceEnrollmentOutcome>();
  const timer = setTimeout(() => {
    deadline.abort();
    timedOut.resolve({ status: "unavailable", reason: "enrollment timed out" });
  }, caller.timeoutMs ?? DEVICE_ENROLLMENT_TIMEOUT_MS);
  const work = enroll(input, caller);
  // Work abandoned at the deadline usually ends by rejecting, with an abort
  // or with the sign-in check its writes run. Nobody is waiting for it by
  // then, so that rejection is observed here rather than left unhandled.
  work.catch(() => undefined);
  try {
    return await Promise.race([timedOut.promise, work]);
  } finally {
    clearTimeout(timer);
  }
}

async function enroll(
  input: Deadlined,
  caller: DeviceEnrollmentInput,
): Promise<DeviceEnrollmentOutcome> {
  const scope = {
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
  };
  const context: Enrolling = {
    input,
    scope,
    identity: {
      userId: input.userId,
      rootSigningPublicKey: input.rootSigningKeyPair.signingPublicKey,
      rootRecoveryPublicKey: input.rootRecoveryKeyPair.publicKey,
    },
  };
  try {
    let stored = await loadHeld(context);
    if (stored && "outcome" in stored) return stored.outcome;
    for (let tries = 0; tries < MAX_ATTEMPTS; tries += 1) {
      if (!input.isCurrent()) return SUPERSEDED;
      const next = await attemptOrReload(context, stored);
      if (next && "outcome" in next) return next.outcome;
      stored = next;
    }
    return { status: "unavailable", reason: "the chain kept changing" };
  } catch (error) {
    // A chain that failed verification is evidence, whenever it surfaces.
    if (error instanceof KeyingVerificationError) throw error;
    if (!caller.isCurrent()) return SUPERSEDED;
    if (error instanceof Unavailable) {
      return { status: "unavailable", reason: error.message };
    }
    throw error;
  }
}
