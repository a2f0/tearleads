import {
  assertUserDeviceChainExtendsCheckpoint,
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateUserDeviceKeys,
  KeyingVerificationError,
  recoverUserKeyEpochSecrets,
  type UserDeviceChainProgress,
  type UserDeviceStateCheckpoint,
  type UserRootIdentity,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  type HeldUserDeviceEnrollment,
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
  type UserDeviceEnrollment,
  UserDeviceEnrollmentConflictError,
} from "../../data/trustedUserIdentity";
import { compareServedChainHead, probeChainHead } from "./deviceChainHead";
import {
  type HeadKeysRead,
  readChain,
  readVerifiedHead,
  startHeadKeysRead,
  Unavailable,
} from "./deviceChainRead";
import {
  type Deadlined,
  type DeviceEnrollmentInput,
  requireRootKeyPairs,
  resolveEnrollmentRootIdentity,
} from "./deviceEnrollmentInput";
import {
  classifyEnrollmentError,
  type DeviceEnrollmentOutcome,
  SUPERSEDED,
} from "./deviceEnrollmentOutcome";

export {
  type Deadlined,
  type DeviceEnrollmentInput,
  type DeviceEnrollmentOutcome,
  readChain,
  readVerifiedHead,
  Unavailable,
};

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
 * A sign-in waits for enrollment. An enrolled install compares the head the
 * sign-in reported, or failing that one page of what follows the state it
 * last verified, with that state: an unchanged head confirms the enrollment
 * and the key epochs stored with it, and anything else is read and verified
 * in full. Later stages sign in with the device key, so
 * enrollment has to be settled before the session is used; the read is
 * bounded and every failure ends as an outcome the sign-in ignores.
 */
/** Commits lost to another install are re-read and retried this many times. */
const MAX_ATTEMPTS = 3;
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

type Step =
  | { readonly kind: "done"; readonly outcome: DeviceEnrollmentOutcome }
  | {
      readonly kind: "retry";
      readonly stored: HeldUserDeviceEnrollment | null;
    };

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

/**
 * The chain's head is the state this install enrolled at or last verified.
 * Every writer of an `enrolled` row stores, with the checkpoint, the key
 * epochs unwrapped at that state and the device keys the state names, so
 * neither the chain nor the head's envelopes say anything it does not hold.
 */
function confirmHeld(
  context: Enrolling,
  stored: Extract<HeldUserDeviceEnrollment, { status: "enrolled" }>,
): Step {
  assertCurrent(context);
  context.input.onEnrolledKeyEpochSecrets?.(stored.keyEpochSecrets);
  return {
    kind: "done",
    outcome: { status: "enrolled", deviceId: stored.deviceId },
  };
}

/** Whether the chain's head is still the state `stored` was written with. */
async function headUnchanged(
  context: Enrolling,
  stored: Extract<HeldUserDeviceEnrollment, { status: "enrolled" }>,
  signInHead: UserDeviceStateCheckpoint | undefined,
): Promise<boolean> {
  if (stored.keyEpochSecrets.length === 0) return false;
  // The sign-in read its head before this enrollment was loaded. Another tab
  // on this database may have committed and stored a newer state since, so a
  // head behind the checkpoint is old news, not a rollback: ask again.
  const head =
    signInHead && signInHead.version >= stored.checkpoint.version
      ? compareServedChainHead(stored.checkpoint, {
          head: signInHead,
          linkCount: 0,
        })
      : await probeChainHead(context.input, stored.checkpoint);
  return head === "unchanged";
}

/** The chain names this install: unwrap every key epoch with its own key. */
async function confirm(
  context: Enrolling,
  stored: HeldUserDeviceEnrollment,
  progress: UserDeviceChainProgress,
  keysRead: HeadKeysRead | undefined,
): Promise<Step> {
  const head = await readVerifiedHead(context.input, progress, keysRead);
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
 * The chain does not name this install: the root identity adds it, described
 * as its host describes it. The device keys are stored as pending before the
 * state is sent, so a sign-in that ends between the two never leaves the chain
 * naming keys nobody holds; the next sign-in finds the pending keys and either
 * confirms or sends them again.
 */
async function add(
  context: Enrolling,
  stored: HeldUserDeviceEnrollment | null,
  progress: UserDeviceChainProgress | null,
  keysRead: HeadKeysRead | undefined,
): Promise<Step> {
  const { identity, input } = context;
  const { rootRecoveryKeyPair, rootSigningKeyPair } =
    requireRootKeyPairs(input);
  const head = progress
    ? await readVerifiedHead(input, progress, keysRead)
    : null;
  if (progress && !head) return { kind: "retry", stored };
  const keyEpochSecrets = head
    ? await recoverUserKeyEpochSecrets({
        verified: head,
        deviceId: null,
        secretKey: rootRecoveryKeyPair.secretKey,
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
        descriptor: input.descriptor ?? null,
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets,
    signer: {
      kind: "root",
      signingPrivateKey: rootSigningKeyPair.signingPrivateKey,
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

/**
 * An install that is not enrolled needs the chain, to join it, and the head's
 * envelopes, to recover the key epochs. With a chain to expect, both are asked
 * for at once. The envelopes are judged only after the chain is verified, as
 * when they were read after it, and go unread when there turns out to be no
 * chain or the chain has removed this install.
 *
 * An enrolled install whose head moved may have been removed, and then reads
 * no envelopes: it asks only once the chain names it.
 */
function startKeysReadBesideChain(
  context: Enrolling,
  stored: HeldUserDeviceEnrollment | null,
  chainSeen: boolean,
): HeadKeysRead | undefined {
  if (stored?.status === "enrolled") return undefined;
  return chainSeen || stored?.checkpoint
    ? startHeadKeysRead(context.input)
    : undefined;
}

/**
 * One pass over the chain. `chainSeen` says this sign-in has reason to expect
 * a chain: its response reported a head, or this pass is a retry.
 */
async function attempt(
  context: Enrolling,
  stored: HeldUserDeviceEnrollment | null,
  signInHead: UserDeviceStateCheckpoint | undefined,
  chainSeen: boolean,
): Promise<Step> {
  if (
    stored?.status === "enrolled" &&
    (await headUnchanged(context, stored, signInHead))
  ) {
    return confirmHeld(context, stored);
  }
  const keysRead = startKeysReadBesideChain(context, stored, chainSeen);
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
    return confirm(context, stored, progress, keysRead);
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
  return add(context, stored, progress, keysRead);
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
  signInHead: UserDeviceStateCheckpoint | undefined,
  chainSeen: boolean,
): Promise<Awaited<ReturnType<typeof loadHeld>>> {
  try {
    const step = await attempt(context, stored, signInHead, chainSeen);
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
 * verification, which the caller reports; an unreachable server, a transient
 * local database lock/unavailability, or a sign-in that ended is an outcome,
 * not an error.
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
  const identity = resolveEnrollmentRootIdentity(input);
  if (!identity) {
    return { status: "unavailable", reason: "root public identity is missing" };
  }
  const context: Enrolling = {
    identity,
    input,
    scope: {
      identityTrustDomain: input.identityTrustDomain,
      userId: input.userId,
    },
  };
  try {
    let stored = await loadHeld(context);
    if (stored && "outcome" in stored) return stored.outcome;
    for (let tries = 0; tries < MAX_ATTEMPTS; tries += 1) {
      if (!input.isCurrent()) return SUPERSEDED;
      // A retry follows a head that moved or a commit the chain refused.
      const signInHead = tries === 0 ? input.signInHead : undefined;
      const next = await attemptOrReload(
        context,
        stored,
        signInHead,
        tries > 0 || signInHead !== undefined,
      );
      if (next && "outcome" in next) return next.outcome;
      stored = next;
    }
    return { status: "unavailable", reason: "the chain kept changing" };
  } catch (error) {
    return classifyEnrollmentError(error, caller.isCurrent);
  }
}
