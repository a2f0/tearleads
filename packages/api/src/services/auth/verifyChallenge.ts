import {
  containers,
  userDeviceStates,
  userDevices,
  users,
  userTwoFactor,
} from "@tearleads/api-shared/schema";
import {
  authChallengeSigningBytes,
  toFingerprint,
  verify,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type { TwoFactorLoginCode } from "@tearleads/validators/request";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { twoFactorRequiredOrganizationIdsSql } from "../../middleware/userActivity";
import { readTwoFactorSecretKey } from "../../utils/serverSecrets";
import { takeSignInChallenge } from "../../workflows/auth/signInChallenge";
import { resolveLoginSecondFactor } from "../../workflows/auth/twoFactor/loginSecondFactor";
import {
  type TwoFactorRecord,
  twoFactorRecordColumns,
} from "../../workflows/auth/twoFactor/store";
import { holdsRootSql } from "../../workflows/root/operatorOrganization";
import type { ApiServiceRuntime } from "../runtime";
import { openLoginSession } from "./loginSession";
import { signInKeyOwner } from "./signInKey";

interface VerifyChallengeInput {
  /** The origin this API expects challenges to be signed for. */
  apiOrigin: string;
  fingerprint: string;
  ipAddress?: string | null | undefined;
  /** Canonical base64 of the ML-DSA-87 signature. */
  signature: string;
  /** A typed second factor, for an identity with two-factor turned on. */
  twoFactor?: TwoFactorLoginCode | undefined;
  /** A remembered device's token, standing in for a typed second factor. */
  twoFactorDeviceToken?: string | undefined;
}

interface VerifyChallengeResult {
  /** Administration of the operator organization; gates the root console. */
  isRoot: boolean;
  organizationId: string;
  rootContainerId: string | null;
  /** The new session's id, which a websocket ticket for it binds to. */
  sessionId: string;
  token: string;
  /** Issued when a typed code asked to remember this device. */
  twoFactorDeviceToken: string | null;
  /**
   * The head of the user's device chain as the sign-in read it, or null for a
   * user with no chain.
   */
  userDeviceHead: { stateHash: string; userId: string; version: number } | null;
  userId: string;
}

type VerifyChallengeErrorReason =
  | "account_deleted"
  | "account_suspended"
  | "challenge_not_found"
  | "invalid_signature"
  | "two_factor_invalid"
  | "two_factor_locked"
  | "two_factor_required"
  | "unknown_fingerprint";

export class VerifyChallengeError extends Error {
  constructor(
    message: string,
    readonly reason: VerifyChallengeErrorReason,
  ) {
    super(message);
  }
}

function deletedError(): VerifyChallengeError {
  return new VerifyChallengeError("Account deleted", "account_deleted");
}

function suspendedError(): VerifyChallengeError {
  return new VerifyChallengeError("Account suspended", "account_suspended");
}

const secondFactorRefusals = {
  invalid: ["Invalid two-factor code", "two_factor_invalid"],
  locked: [
    "Too many invalid two-factor codes; try again later",
    "two_factor_locked",
  ],
  required: ["Two-factor code required", "two_factor_required"],
} as const;

function joinedTwoFactorRecord(row: {
  readonly id: string;
  readonly twoFactorEnabledAt: Date | null;
  readonly twoFactorFailedAttempts: number | null;
  readonly twoFactorLastUsedStep: number | null;
  readonly twoFactorLockedUntil: Date | null;
  readonly twoFactorSecretCiphertext: string | null;
}): TwoFactorRecord | null {
  if (row.twoFactorSecretCiphertext === null) return null;
  return {
    enabledAt: row.twoFactorEnabledAt,
    failedAttempts: row.twoFactorFailedAttempts ?? 0,
    lastUsedStep: row.twoFactorLastUsedStep,
    lockedUntil: row.twoFactorLockedUntil,
    secretCiphertext: row.twoFactorSecretCiphertext,
    userId: row.id,
  };
}

async function requireSecondFactor(
  runtime: ApiServiceRuntime,
  input: VerifyChallengeInput,
  record: TwoFactorRecord | null,
) {
  const secondFactor = await resolveLoginSecondFactor({
    answer: input.twoFactor,
    deviceToken: input.twoFactorDeviceToken,
    deviceTrust: runtime.keyValueStore,
    executor: runtime.db,
    now: new Date(),
    record,
    serverSecret: readTwoFactorSecretKey(),
  });
  if (
    secondFactor.status === "verified" ||
    secondFactor.status === "not_enabled"
  ) {
    return secondFactor;
  }
  const [message, reason] = secondFactorRefusals[secondFactor.status];
  throw new VerifyChallengeError(message, reason);
}

/** Stores the session, refusing it if the standing changed since sign-in. */
async function openVerifiedSession(
  runtime: ApiServiceRuntime,
  input: VerifyChallengeInput,
  standing: {
    readonly deviceId: string | null;
    /** The session records the user's root key, whichever key signed in. */
    readonly rootFingerprint: string;
    readonly twoFactorRequiredOrganizationIds: readonly string[];
    readonly twoFactorVerified: boolean;
    readonly userId: string;
  },
): Promise<{ readonly sessionId: string; readonly token: string }> {
  const { rootFingerprint, ...rest } = standing;
  const session = await openLoginSession(runtime, {
    fingerprint: rootFingerprint,
    ipAddress: input.ipAddress,
    ...rest,
  });
  if (session.status === "deleted") throw deletedError();
  if (session.status === "suspended") throw suspendedError();
  if (session.status === "device_removed") {
    throw new VerifyChallengeError(
      "Unknown fingerprint",
      "unknown_fingerprint",
    );
  }
  if (session.status === "two_factor_required") {
    // Two-factor was turned on while this sign-in was in flight.
    const [message, reason] = secondFactorRefusals.required;
    throw new VerifyChallengeError(message, reason);
  }
  return session;
}

/**
 * The user a sign-in key belongs to, with what sign-in decides on. The root
 * container joins the user row: `containers_org_root_idx` is a unique partial
 * index, so the join yields at most one row. The head of the user's device
 * chain joins it too, read backwards from the primary key in the statement
 * that reads the signing device, so an enrolled install is told in the
 * sign-in's response whether the chain moved past what it verified.
 */
async function loadSignInUser(runtime: ApiServiceRuntime, fingerprint: string) {
  const deviceHead = runtime.db
    .select({
      stateHash: userDeviceStates.stateHash,
      version: userDeviceStates.version,
    })
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, users.id))
    .orderBy(desc(userDeviceStates.version))
    .limit(1)
    .as("user_device_head");
  const [user] = await runtime.db
    .select({
      defaultOrganizationId: users.defaultOrganizationId,
      deletedAt: users.deletedAt,
      id: users.id,
      isRoot: holdsRootSql(users.id),
      rootContainerId: containers.id,
      // Null unless an active device's key is the one signing in.
      deviceId: userDevices.deviceId,
      deviceSigningPublicKey: userDevices.signingPublicKey,
      deviceHeadStateHash: deviceHead.stateHash,
      deviceHeadVersion: deviceHead.version,
      fingerprint: users.fingerprint,
      signingPublicKey: users.signingPublicKey,
      suspendedAt: users.suspendedAt,
      twoFactorEnabledAt: twoFactorRecordColumns.enabledAt,
      twoFactorFailedAttempts: twoFactorRecordColumns.failedAttempts,
      twoFactorLastUsedStep: twoFactorRecordColumns.lastUsedStep,
      twoFactorLockedUntil: twoFactorRecordColumns.lockedUntil,
      twoFactorRequiredOrganizationIds: twoFactorRequiredOrganizationIdsSql,
      twoFactorSecretCiphertext: twoFactorRecordColumns.secretCiphertext,
    })
    .from(users)
    .leftJoin(
      containers,
      and(
        eq(containers.organizationId, users.defaultOrganizationId),
        isNull(containers.parentId),
        isNull(containers.systemSlot),
      ),
    )
    .leftJoin(userTwoFactor, eq(userTwoFactor.userId, users.id))
    .leftJoin(
      userDevices,
      and(
        eq(userDevices.userId, users.id),
        eq(userDevices.signingKeyFingerprint, fingerprint),
        isNull(userDevices.removedVersion),
      ),
    )
    .leftJoinLateral(deviceHead, sql`true`)
    .where(signInKeyOwner(runtime.db, fingerprint))
    .limit(1);
  return user;
}

export async function verifyChallenge(
  runtime: ApiServiceRuntime,
  input: VerifyChallengeInput,
): Promise<VerifyChallengeResult> {
  const challenge = await takeSignInChallenge(
    runtime.keyValueStore,
    input.fingerprint,
  );
  if (!challenge) {
    throw new VerifyChallengeError(
      "Challenge expired or not found",
      "challenge_not_found",
    );
  }

  const user = await loadSignInUser(runtime, input.fingerprint);

  if (!user) {
    throw new VerifyChallengeError(
      "Unknown fingerprint",
      "unknown_fingerprint",
    );
  }

  // A device signs in with its own key (#3503); the root identity with its.
  const publicKey = base64ToBytes(
    user.deviceSigningPublicKey ?? user.signingPublicKey,
  );
  // Defense in depth: the query matches the fingerprint column, but auth should
  // fail closed if stored signing key material ever drifts from that binding.
  if ((await toFingerprint(publicKey)) !== input.fingerprint) {
    throw new VerifyChallengeError(
      "Unknown fingerprint",
      "unknown_fingerprint",
    );
  }

  const challengeBytes = authChallengeSigningBytes({
    apiOrigin: input.apiOrigin,
    challengeHex: challenge.challengeHex,
    fingerprint: input.fingerprint,
  });
  const signatureBytes = base64ToBytes(input.signature);

  if (!verify(signatureBytes, challengeBytes, publicKey)) {
    throw new VerifyChallengeError("Invalid signature", "invalid_signature");
  }
  // Checked only after the signature, so only the key holder learns of it.
  if (user.deletedAt) {
    throw deletedError();
  }
  if (user.suspendedAt) {
    throw suspendedError();
  }

  // Also checked only after the signature: the code check counts toward a
  // lockout, which only the key holder may advance.
  const secondFactor = await requireSecondFactor(
    runtime,
    input,
    joinedTwoFactorRecord(user),
  );
  const session = await openVerifiedSession(runtime, input, {
    // A registration has enrolled the device whose first sign-in this is.
    deviceId: user.deviceId ?? challenge.registeredDeviceId,
    rootFingerprint: user.fingerprint,
    twoFactorRequiredOrganizationIds: user.twoFactorRequiredOrganizationIds,
    twoFactorVerified: secondFactor.status === "verified",
    userId: user.id,
  });

  return {
    rootContainerId: user.rootContainerId,
    isRoot: user.isRoot,
    organizationId: user.defaultOrganizationId,
    sessionId: session.sessionId,
    token: session.token,
    twoFactorDeviceToken:
      secondFactor.status === "verified" ? secondFactor.deviceToken : null,
    userDeviceHead:
      user.deviceHeadStateHash === null || user.deviceHeadVersion === null
        ? null
        : {
            stateHash: user.deviceHeadStateHash,
            userId: user.id,
            version: user.deviceHeadVersion,
          },
    userId: user.id,
  };
}
