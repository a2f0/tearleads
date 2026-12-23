import type {
  TwoFactorConfirmationRequest,
  TwoFactorEnableRequest,
  TwoFactorSetupRequest,
} from "@tearleads/validators/request";
import {
  TWO_FACTOR_ERROR_CODES,
  type TwoFactorEnableResponse,
  type TwoFactorErrorCode,
  type TwoFactorRecoveryCodesResponse,
  type TwoFactorRootKeyRequiredResponse,
  type TwoFactorSetupResponse,
  type TwoFactorStatusResponse,
} from "@tearleads/validators/response";
import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import { readTwoFactorSecretKey } from "../../utils/serverSecrets";
import { checkSecondFactorCode } from "../../workflows/auth/twoFactor/codeCheck";
import { issueTwoFactorDeviceToken } from "../../workflows/auth/twoFactor/deviceTrust";
import { generateRecoveryCodes } from "../../workflows/auth/twoFactor/recoveryCodes";
import {
  twoFactorSetupChallenge,
  verifyTwoFactorEnableRootProof,
  verifyTwoFactorSetupRootProof,
} from "../../workflows/auth/twoFactor/rootProof";
import {
  openTwoFactorSecret,
  sealTwoFactorSecret,
} from "../../workflows/auth/twoFactor/secretSeal";
import {
  confirmTwoFactorEnrollment,
  countRecoveryCodes,
  loadTwoFactorRecord,
  recordFailedCode,
  reissueRecoveryCodes,
  removeTwoFactor,
  savePendingTwoFactorSecret,
  type TwoFactorRecord,
} from "../../workflows/auth/twoFactor/store";
import {
  encodeBase32,
  generateTotpSecret,
  matchTotpStep,
  normalizeTotpCode,
  totpUri,
} from "../../workflows/auth/twoFactor/totp";
import type { ApiServiceRuntime } from "../runtime";

const TOTP_ISSUER = "Tearleads";
/** Enough of the signing fingerprint to tell identities apart in an app. */
const ACCOUNT_NAME_FINGERPRINT_CHARS = 8;

type TwoFactorRequestErrorStatus = 400 | 403 | 409 | 429;
/**
 * Combines the 400/409/429 code enum (`TwoFactorErrorCode`) with the dedicated
 * 403 root-key refusal schema (`TwoFactorRootKeyRequiredResponse["code"]`).
 */
type TwoFactorRequestErrorCode =
  | TwoFactorErrorCode
  | TwoFactorRootKeyRequiredResponse["code"];

export class TwoFactorRequestError extends Error {
  constructor(
    message: string,
    readonly status: TwoFactorRequestErrorStatus,
    readonly code: TwoFactorRequestErrorCode,
  ) {
    super(message);
  }
}

function invalidCode(): TwoFactorRequestError {
  return new TwoFactorRequestError(
    "That code did not match",
    400,
    TWO_FACTOR_ERROR_CODES.invalidCode,
  );
}

function rootKeyRequired(): TwoFactorRequestError {
  return new TwoFactorRequestError(
    "Turning on two-factor authentication requires proof of the identity's root signing key",
    403,
    TWO_FACTOR_ERROR_CODES.rootKeyRequired,
  );
}

function lockedOut(): TwoFactorRequestError {
  return new TwoFactorRequestError(
    "Too many invalid codes; try again later",
    429,
    TWO_FACTOR_ERROR_CODES.locked,
  );
}

function notEnabled(): TwoFactorRequestError {
  return new TwoFactorRequestError(
    "Two-factor authentication is not turned on",
    409,
    TWO_FACTOR_ERROR_CODES.notEnabled,
  );
}

/** The session store calls that turning two-factor on or off makes. */
export interface TwoFactorSessionStore {
  readonly destroyUserSession: (input: {
    sessionId: string;
    userId: string;
  }) => Promise<boolean>;
  readonly listUserSessions: (input: {
    currentToken: string;
    userId: string;
  }) => Promise<readonly { readonly id: string }[]>;
  readonly updateSessionTwoFactorStanding: (input: {
    readonly sessionToken: string;
    readonly standing: {
      readonly twoFactorRequiredOrganizationIds: readonly string[];
      readonly twoFactorVerified: boolean;
    };
  }) => Promise<boolean>;
}

export interface TwoFactorCaller {
  /** The canonical API origin root-key proofs must be signed for. */
  readonly apiOrigin: string;
  readonly fingerprint: string;
  /** Organizations whose requirement this session's standing records. */
  readonly requiredOrganizationIds: readonly string[];
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly sessionVerified: boolean;
  readonly userId: string;
}

async function revokeUserSessions(
  sessions: TwoFactorSessionStore,
  userId: string,
  keepSessionId: string | null,
): Promise<void> {
  const live = await sessions.listUserSessions({ currentToken: "", userId });
  const ended = await Promise.allSettled(
    live
      .filter((session) => session.id !== keepSessionId)
      .map((session) =>
        sessions.destroyUserSession({ sessionId: session.id, userId }),
      ),
  );
  const failures = ended.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length > 0) {
    throw new AggregateError(failures, "Failed to end every session", {
      cause: failures[0],
    });
  }
}

/**
 * Runs a step that follows turning two-factor on; null when it failed.
 * Two-factor is stored by then, and only this answer carries the recovery
 * codes, so a failure is reported and not answered. A session that stays
 * unverified, or open, is refused within one activity interval by the check of
 * its standing, and a device that is not remembered asks for a code.
 */
async function finishEnabling<Result>(
  step: () => Promise<Result>,
): Promise<Result | null> {
  try {
    return await step();
  } catch (error) {
    console.error("Failed to finish turning two-factor on:", error);
    reportBackgroundFailure(error);
    return null;
  }
}

export async function getTwoFactorStatus(
  runtime: ApiServiceRuntime,
  caller: TwoFactorCaller,
): Promise<TwoFactorStatusResponse> {
  const record = await loadTwoFactorRecord(runtime.db, caller.userId);
  const enabled = Boolean(record?.enabledAt);
  return {
    enabled,
    recoveryCodesRemaining: enabled
      ? await countRecoveryCodes(runtime.db, caller.userId)
      : 0,
    requiredByOrganizationIds: caller.sessionVerified
      ? []
      : [...caller.requiredOrganizationIds],
    sessionVerified: caller.sessionVerified,
  };
}

export async function beginTwoFactorSetup(
  runtime: ApiServiceRuntime,
  caller: TwoFactorCaller,
  request: TwoFactorSetupRequest,
): Promise<TwoFactorSetupResponse> {
  const verified = await verifyTwoFactorSetupRootProof({
    apiOrigin: caller.apiOrigin,
    challengeStore: runtime.keyValueStore,
    executor: runtime.db,
    rootSignature: request.rootSignature,
    userId: caller.userId,
  });
  if (!verified) throw rootKeyRequired();

  const secret = generateTotpSecret();
  const secretCiphertext = await sealTwoFactorSecret({
    secret,
    serverSecret: readTwoFactorSecretKey(),
    userId: caller.userId,
  });
  const saved = await savePendingTwoFactorSecret(runtime.db, {
    now: new Date(),
    secretCiphertext,
    userId: caller.userId,
  });
  if (!saved) {
    throw new TwoFactorRequestError(
      "Two-factor authentication is already turned on",
      409,
      TWO_FACTOR_ERROR_CODES.alreadyEnabled,
    );
  }
  return {
    otpauthUri: totpUri({
      accountName: caller.fingerprint.slice(0, ACCOUNT_NAME_FINGERPRINT_CHARS),
      issuer: TOTP_ISSUER,
      secret,
    }),
    secret: encodeBase32(secret),
    setupChallenge: twoFactorSetupChallenge({
      secretCiphertext,
      userId: caller.userId,
    }),
  };
}

function setupMissing(): TwoFactorRequestError {
  return new TwoFactorRequestError(
    "Start authenticator setup first",
    409,
    TWO_FACTOR_ERROR_CODES.setupMissing,
  );
}

async function requirePendingRecord(
  runtime: ApiServiceRuntime,
  caller: TwoFactorCaller,
  request: Pick<TwoFactorEnableRequest, "rootSignature" | "setupChallenge">,
  now: Date,
): Promise<TwoFactorRecord> {
  const record = await loadTwoFactorRecord(runtime.db, caller.userId);
  if (!record) throw setupMissing();
  if (record.enabledAt) {
    throw new TwoFactorRequestError(
      "Two-factor authentication is already turned on",
      409,
      TWO_FACTOR_ERROR_CODES.alreadyEnabled,
    );
  }
  // Verify root-key proof before checking lockouts or TOTP codes, so a device
  // without the root key can neither finish setup nor advance failure counts.
  const proof = await verifyTwoFactorEnableRootProof({
    apiOrigin: caller.apiOrigin,
    executor: runtime.db,
    rootSignature: request.rootSignature,
    secretCiphertext: record.secretCiphertext,
    setupChallenge: request.setupChallenge,
    userId: caller.userId,
  });
  if (proof === "invalid_root_signature") throw rootKeyRequired();
  if (proof === "setup_mismatch") throw setupMissing();
  if (record.lockedUntil && record.lockedUntil > now) throw lockedOut();
  return record;
}

async function rejectFailedEnrollment(input: {
  readonly now: Date;
  readonly record: TwoFactorRecord;
  readonly runtime: ApiServiceRuntime;
  readonly userId: string;
}): Promise<never> {
  const latest = await loadTwoFactorRecord(input.runtime.db, input.userId);
  if (latest?.enabledAt) {
    throw new TwoFactorRequestError(
      "Two-factor authentication is already turned on",
      409,
      TWO_FACTOR_ERROR_CODES.alreadyEnabled,
    );
  }
  const lockedUntil = await recordFailedCode(input.runtime.db, {
    expectedSecretCiphertext: input.record.secretCiphertext,
    now: input.now,
    phase: "pending",
    userId: input.userId,
  });
  throw lockedUntil ? lockedOut() : invalidCode();
}

/**
 * Confirms the pending secret with a code and turns two-factor on: the
 * calling session counts as verified and every other session is revoked, so
 * each other device signs in again with a code.
 */
export async function enableTwoFactor(
  runtime: ApiServiceRuntime,
  sessions: TwoFactorSessionStore,
  caller: TwoFactorCaller,
  request: TwoFactorEnableRequest,
): Promise<TwoFactorEnableResponse> {
  const now = new Date();
  const serverSecret = readTwoFactorSecretKey();
  const record = await requirePendingRecord(runtime, caller, request, now);
  const code = normalizeTotpCode(request.code);
  const step =
    code === null
      ? null
      : matchTotpStep({
          code,
          lastUsedStep: record.lastUsedStep,
          nowMs: now.getTime(),
          secret: await openTwoFactorSecret({
            sealed: record.secretCiphertext,
            serverSecret,
            userId: caller.userId,
          }),
        });
  const recoveryCodes = generateRecoveryCodes({
    serverSecret,
    userId: caller.userId,
  });
  const enabledAt =
    step === null
      ? null
      : await confirmTwoFactorEnrollment(runtime.db, {
          expectedSecretCiphertext: record.secretCiphertext,
          hashes: recoveryCodes.hashes,
          now,
          step,
          userId: caller.userId,
        });
  if (!enabledAt) {
    return rejectFailedEnrollment({
      now,
      record,
      runtime,
      userId: caller.userId,
    });
  }

  await finishEnabling(() =>
    sessions.updateSessionTwoFactorStanding({
      sessionToken: caller.sessionToken,
      standing: {
        twoFactorRequiredOrganizationIds: [],
        twoFactorVerified: true,
      },
    }),
  );
  await finishEnabling(() =>
    revokeUserSessions(sessions, caller.userId, caller.sessionId),
  );
  const deviceToken = request.rememberDevice
    ? await finishEnabling(() =>
        issueTwoFactorDeviceToken(runtime.keyValueStore, {
          enabledAt,
          userId: caller.userId,
        }),
      )
    : null;
  return {
    enabled: true,
    recoveryCodes: [...recoveryCodes.codes],
    ...(deviceToken === null ? {} : { deviceToken }),
  };
}

async function requireConfirmedCaller(
  runtime: ApiServiceRuntime,
  caller: TwoFactorCaller,
  request: TwoFactorConfirmationRequest,
): Promise<void> {
  const record = await loadTwoFactorRecord(runtime.db, caller.userId);
  if (!record?.enabledAt) throw notEnabled();
  const outcome = await checkSecondFactorCode({
    answer: request,
    executor: runtime.db,
    now: new Date(),
    record,
    serverSecret: readTwoFactorSecretKey(),
  });
  if (outcome.status === "locked") throw lockedOut();
  if (outcome.status === "invalid") throw invalidCode();
}

/**
 * Turns two-factor off after a code, forgetting the secret, the recovery
 * codes, and (through the changed record) every remembered device. Every
 * session is revoked, the caller's too: each renews silently with a standing
 * that again carries the organizations requiring two-factor.
 */
export async function disableTwoFactor(
  runtime: ApiServiceRuntime,
  sessions: TwoFactorSessionStore,
  caller: TwoFactorCaller,
  request: TwoFactorConfirmationRequest,
): Promise<TwoFactorStatusResponse> {
  await requireConfirmedCaller(runtime, caller, request);
  await removeTwoFactor(runtime.db, caller.userId);
  await revokeUserSessions(sessions, caller.userId, null);
  // The caller's session is gone; its renewal reports the standing afresh.
  return {
    enabled: false,
    recoveryCodesRemaining: 0,
    requiredByOrganizationIds: [],
    sessionVerified: false,
  };
}

export async function regenerateTwoFactorRecoveryCodes(
  runtime: ApiServiceRuntime,
  caller: TwoFactorCaller,
  request: TwoFactorConfirmationRequest,
): Promise<TwoFactorRecoveryCodesResponse> {
  await requireConfirmedCaller(runtime, caller, request);
  const recoveryCodes = generateRecoveryCodes({
    serverSecret: readTwoFactorSecretKey(),
    userId: caller.userId,
  });
  await reissueRecoveryCodes(runtime.db, {
    hashes: recoveryCodes.hashes,
    now: new Date(),
    userId: caller.userId,
  });
  return { recoveryCodes: [...recoveryCodes.codes] };
}
