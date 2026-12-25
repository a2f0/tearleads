import type { EngineRemoteTwoFactorInput } from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import type { SessionSignInRefusal } from "../../client/session/sessionTypes";
import {
  createDocumentSignerDeviceId,
  DOCUMENTS_APP_KIND,
} from "../../data/documents/documentConstants";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { runEngineSyncStart } from "../engineForegroundWork";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "../engineRemoteWorkflow";
import {
  buildEnrollDeviceInput,
  buildRootKeysFromIdentity,
  ensureUnauthenticatedEngineSyncActive,
} from "./engineAuthSessionHelpers";
import { performRemoteEngineLogout } from "./engineDeviceLogout";
import {
  clearDeferredEnrollmentNeeded,
  isEnrollmentCurrentForHead,
  type RootLoginEnrollmentOutcome,
  reportDeferredEnrollmentNeeded,
  runDeduplicatedRootLoginEnrollment,
} from "./engineEnrollmentRetryBus";
import { isRetryableEnrollmentError } from "./engineEnrollmentRetryMachine";

export async function resolveBoundUserIdStrictly(
  client: EngineClient,
  identityTrustDomain: string,
  tearleads: Tearleads,
): Promise<
  { readonly ok: true; readonly userId: string | null } | { readonly ok: false }
> {
  const existingUserId = tearleads.session.userId;
  const signingFingerprint = tearleads.identity.signingFingerprint;
  if (existingUserId || !signingFingerprint) {
    return { ok: true, userId: existingUserId };
  }
  try {
    const res = await client.dispatch({
      identityTrustDomain,
      method: "getBoundUserId",
      signingKeyFingerprint: signingFingerprint,
    });
    return res.kind === "boundUserId"
      ? { ok: true, userId: res.userId }
      : { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Asks the engine to sign in. It gets the root key whenever this install holds it, and
 * decides by the device that it has stored whether that key may be used.
 */
export async function dispatchEngineLoginWorkflow(input: {
  readonly addDevice?: boolean | undefined;
  readonly challengeHex?: string | undefined;
  readonly client: EngineClient;
  readonly identitySnapshot: Tearleads["identity"]["snapshot"];
  readonly twoFactor?: EngineRemoteTwoFactorInput | undefined;
  readonly twoFactorDeviceToken: string | null;
  readonly userId: string | null;
}): Promise<Readonly<Record<string, unknown>>> {
  const { signingFingerprint, signingKeyPair } = input.identitySnapshot;
  return runEngineRemoteAuthWorkflow(input.client, {
    addDevice: input.addDevice === true,
    ...(input.challengeHex ? { challengeHex: input.challengeHex } : {}),
    claimToken: generateEngineClaimToken(),
    installSession: true,
    operation: "login",
    ...(signingFingerprint
      ? { rootSigningKeyFingerprint: signingFingerprint }
      : {}),
    ...(signingKeyPair
      ? {
          signingPublicKeyBase64: bytesToBase64(
            signingKeyPair.signingPublicKey,
          ),
          signingSecretKeyBase64: bytesToBase64(
            signingKeyPair.signingPrivateKey,
          ),
        }
      : {}),
    ...(input.twoFactor ? { twoFactor: input.twoFactor } : {}),
    ...(input.twoFactorDeviceToken
      ? { twoFactorDeviceToken: input.twoFactorDeviceToken }
      : {}),
    ...(input.userId ? { userId: input.userId } : {}),
  });
}

/** What a failed sign-in says of this install's device, if anything. */
export function signInRefusalOf(error: unknown): SessionSignInRefusal {
  if (!(error instanceof EngineRemoteWorkflowError)) return null;
  switch (error.errorCode) {
    case "device_removed":
    // The API does not know its key. Only a removal explains that.
    case "device_unregistered":
      return "device_removed";
    case "device_unknown":
      return "device_unknown";
    default:
      return null;
  }
}

/** Signs in again, without a second factor and without adding this install. */
export async function runEngineRenewalLogin(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly identitySnapshot: Tearleads["identity"]["snapshot"];
  readonly twoFactorDeviceToken: string | null;
  readonly userId: string | null;
}): Promise<
  | { readonly data: Readonly<Record<string, unknown>>; readonly ok: true }
  | {
      readonly error: unknown;
      readonly ok: false;
      readonly signInRefusal: SessionSignInRefusal;
    }
> {
  try {
    await ensureUnauthenticatedEngineSyncActive(
      input.client,
      input.apiBaseUrl,
      input.identitySnapshot.signingFingerprint,
    );
    return { data: await dispatchEngineLoginWorkflow(input), ok: true };
  } catch (error: unknown) {
    return { error, ok: false, signInRefusal: signInRefusalOf(error) };
  }
}

async function runRootDeviceEnrollment(input: {
  readonly apiOrigin: string;
  readonly client: EngineClient;
  readonly enrolledDeviceId: string | null;
  readonly isCurrent: () => boolean;
  readonly rootKeys: NonNullable<ReturnType<typeof buildRootKeysFromIdentity>>;
  readonly serverHeadHash: string | null;
  readonly serverHeadVersion: number | null;
  readonly signingFingerprint: string | null;
  readonly tearleads: Tearleads;
  readonly token: string;
  readonly userId: string;
}): Promise<"enrolled" | "left" | "removed"> {
  const { apiOrigin, client, isCurrent, rootKeys, token, userId } = input;
  try {
    await runEngineSyncStart(client, async () => {
      if (!isCurrent()) return;
      await client.dispatch({
        config: {
          apiOrigin,
          appKind: DOCUMENTS_APP_KIND,
          deviceId:
            input.enrolledDeviceId ??
            (input.signingFingerprint
              ? createDocumentSignerDeviceId(input.signingFingerprint)
              : "root-device"),
          userId,
        },
        initialCrawl: false,
        method: "syncStart",
        session: { issuedAtMs: Date.now(), token, userId },
      });
    });
    const enrollDevice = await buildEnrollDeviceInput(
      input.tearleads,
      rootKeys,
      userId,
    );
    const data = await runEngineRemoteAuthWorkflow(client, enrollDevice, {
      mayStart: isCurrent,
    });
    clearDeferredEnrollmentNeeded(client, userId);
    return readEnrollmentOutcome(data);
  } catch (error: unknown) {
    if (!isCurrent()) return "left";
    const resolvedSigningFingerprint =
      input.signingFingerprint ?? input.tearleads.identity.signingFingerprint;
    if (isRetryableEnrollmentError(error) && resolvedSigningFingerprint) {
      reportDeferredEnrollmentNeeded(client, {
        apiOrigin,
        serverHeadHash: input.serverHeadHash,
        serverHeadVersion: input.serverHeadVersion,
        signingFingerprint: resolvedSigningFingerprint,
        userId,
      });
    } else {
      clearDeferredEnrollmentNeeded(client, userId);
    }
    throw error;
  }
}

export function readEnrollmentOutcome(
  data: Readonly<Record<string, unknown>>,
): "enrolled" | "removed" {
  return readNonEmptyString(readRecordField(data, "outcome")) === "removed"
    ? "removed"
    : "enrolled";
}

const END_SESSION_TIMEOUT_MS = 1_500;

/**
 * Ends the session that told this install of its removal, on the server too. If the
 * server cannot be reached in time, that session runs out by itself.
 */
export async function endRemovedDeviceSession(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
): Promise<void> {
  await performRemoteEngineLogout({
    apiBaseUrl,
    client,
    revokeCurrentDevice: false,
    tearleads,
    timeoutMs: END_SESSION_TIMEOUT_MS,
  });
}

/**
 * Enrolls the local install on the user's device chain after a root-key login
 * (for example, signing back in after wiping local data) so Rust SQLite holds
 * the enrolled device keys and unwrapped user key epochs before live sync and
 * system bootstrap start.
 *
 * Asks `isCurrent` before it sends anything: whoever signs out meanwhile does not want
 * this install on the account.
 */
export async function ensureRootLoginDeviceEnrolled(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly data: Readonly<Record<string, unknown>>;
  readonly isCurrent: () => boolean;
  readonly signingFingerprint: string | null;
  readonly tearleads: Tearleads;
}): Promise<RootLoginEnrollmentOutcome> {
  const apiOrigin = resolveCanonicalApiOrigin(input.apiBaseUrl);
  const userId = readNonEmptyString(readRecordField(input.data, "userId"));
  const token = readNonEmptyString(readRecordField(input.data, "token"));
  const rootKeys = buildRootKeysFromIdentity(input.tearleads.identity);
  if (!apiOrigin || !userId || !token || !rootKeys) return "unchanged";

  const enroll = async (): Promise<RootLoginEnrollmentOutcome> => {
    const existing = await input.client
      .dispatch({
        identityTrustDomain: apiOrigin,
        method: "getDeviceEnrollment",
        userId,
      })
      .catch(() => null);
    const enrollment =
      existing?.kind === "deviceEnrollment" ? existing.enrollment : null;
    const serverHeadHash = readNonEmptyString(
      readRecordField(input.data, "userDeviceHeadStateHash"),
    );
    const rawVersion = readRecordField(input.data, "userDeviceHeadVersion");
    const serverHeadVersion =
      typeof rawVersion === "number" ? rawVersion : null;
    if (
      enrollment?.status === "enrolled" &&
      isEnrollmentCurrentForHead(enrollment, serverHeadHash, serverHeadVersion)
    ) {
      clearDeferredEnrollmentNeeded(input.client, userId);
      return "unchanged";
    }
    const outcome = await runRootDeviceEnrollment({
      apiOrigin,
      client: input.client,
      enrolledDeviceId:
        enrollment?.status === "enrolled" ? enrollment.deviceId : null,
      isCurrent: input.isCurrent,
      rootKeys,
      serverHeadHash,
      serverHeadVersion,
      signingFingerprint: input.signingFingerprint,
      tearleads: input.tearleads,
      token,
      userId,
    });
    return outcome === "enrolled" && enrollment?.status === "pending"
      ? "confirmed"
      : outcome;
  };
  let outcome: RootLoginEnrollmentOutcome;
  do {
    outcome = await runDeduplicatedRootLoginEnrollment(input.client, enroll);
    // That can have been the one of an earlier sign-in, which the user has left.
  } while (outcome === "left" && input.isCurrent());
  return outcome;
}

/**
 * Finishes a sign-in or a renewal that may have used the root key: enrolls this
 * install, and refuses if its device was removed. Such an install keeps no session.
 *
 * The server ties a root session to the device that it enrolls, so that a removal
 * ends it. It may have had an enrollment that got no answer before, which ties
 * nothing. So this signs in once more then, with the device's own key. If that
 * fails, the session of the root key stays.
 */
export async function settleEngineSignIn(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly data: Readonly<Record<string, unknown>>;
  readonly identitySnapshot: Tearleads["identity"]["snapshot"];
  readonly isCurrent: () => boolean;
  readonly tearleads: Tearleads;
}): Promise<
  | { readonly data: Readonly<Record<string, unknown>>; readonly ok: true }
  | { readonly ok: false; readonly signInRefusal: "device_removed" }
> {
  const { apiBaseUrl, client, data, identitySnapshot, tearleads } = input;
  const outcome = await ensureRootLoginDeviceEnrolled({
    apiBaseUrl,
    client,
    data,
    isCurrent: input.isCurrent,
    signingFingerprint: identitySnapshot.signingFingerprint,
    tearleads,
  }).catch((error: unknown) => {
    tearleads.logError("Failed to enroll device after sign-in", error);
    return null;
  });
  let settled = data;
  let removed = outcome === "removed";
  if (outcome === "confirmed" && input.isCurrent()) {
    const twoFactorDeviceToken =
      readNonEmptyString(readRecordField(data, "twoFactorDeviceToken")) ??
      tearleads.session.snapshot.twoFactorDeviceToken;
    const own = await runEngineRenewalLogin({
      apiBaseUrl,
      client,
      identitySnapshot,
      twoFactorDeviceToken,
      userId: readNonEmptyString(readRecordField(data, "userId")),
    });
    if (own.ok) settled = { ...own.data, twoFactorDeviceToken };
    else if (own.signInRefusal === "device_removed") removed = true;
    else {
      tearleads.logError("Failed to sign in as the enrolled device", own.error);
    }
  }
  if (!removed) return { data: settled, ok: true };
  if (input.isCurrent()) {
    await endRemovedDeviceSession(client, tearleads, apiBaseUrl);
  }
  return { ok: false, signInRefusal: "device_removed" };
}
