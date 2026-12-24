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

export type EngineLoginKeyResolution =
  | { readonly mode: "enrolled"; readonly userId: string | null }
  | { readonly mode: "root"; readonly userId: string | null }
  | {
      readonly mode: "refused";
      readonly reason?: SessionSignInRefusal | undefined;
    };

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

async function resolveDeviceEnrollmentMode(
  client: EngineClient,
  identityTrustDomain: string,
  userId: string,
  rootKey: { readonly addDevice: boolean } | null,
): Promise<EngineLoginKeyResolution> {
  try {
    const enrolled = await client.dispatch({
      identityTrustDomain,
      method: "getDeviceEnrollment",
      userId,
    });
    if (enrolled.kind !== "deviceEnrollment") return { mode: "refused" };
    if (enrolled.enrollment?.status === "removed") {
      return { mode: "refused", reason: "device_removed" };
    }
    if (enrolled.enrollment?.status === "enrolled") {
      return {
        mode: "enrolled",
        userId: enrolled.enrollment.userId || userId || null,
      };
    }
    if (!rootKey) return { mode: "refused" };
    // The root key would add this install as a new device. It may be one that was
    // removed, so a person has to ask for that.
    if (!enrolled.enrollment && !rootKey.addDevice) {
      return { mode: "refused", reason: "device_unknown" };
    }
    // Also for a pending enrollment that follows a removal: it takes a session to
    // confirm its keys or send them again, and it ends as `removed` if that device
    // was removed meanwhile.
    return { mode: "root", userId: userId || null };
  } catch {
    return { mode: "refused" };
  }
}

/**
 * Resolves whether engine login must use the enrolled device key, may use the
 * root key, or must fail closed — matching `installDeviceHooks.ts` /
 * `sessionDeviceSignIn.ts` (#3580). A missing trust domain, an unreachable
 * binding/enrollment lookup, or a `removed` enrollment NEVER falls back to
 * signing with the root key. Nor does an install that knows its account but has
 * no device keys for it, unless a person asked to `addDevice`. An account that
 * is not known here is being created, its recovery phrase was entered, or this
 * install lost both its session and its database. The last cannot be told from a
 * new install, so it adds itself without being asked.
 */
export async function resolveEngineLoginKey(
  client: EngineClient,
  apiBaseUrl: string,
  tearleads: Tearleads,
  signIn: {
    readonly addDevice?: boolean | undefined;
    readonly challengeHex?: string | undefined;
  } = {},
): Promise<EngineLoginKeyResolution> {
  const { signingKeyPair } = tearleads.identity;
  if (signIn.challengeHex) {
    return signingKeyPair
      ? { mode: "root", userId: tearleads.session.userId }
      : { mode: "refused" };
  }
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  if (!identityTrustDomain) return { mode: "refused" };

  const bound = await resolveBoundUserIdStrictly(
    client,
    identityTrustDomain,
    tearleads,
  );
  if (!bound.ok) return { mode: "refused" };
  if (!signingKeyPair) {
    return resolveDeviceEnrollmentMode(
      client,
      identityTrustDomain,
      bound.userId ?? "",
      null,
    );
  }
  if (!bound.userId) return { mode: "root", userId: null };
  return resolveDeviceEnrollmentMode(
    client,
    identityTrustDomain,
    bound.userId,
    { addDevice: signIn.addDevice === true },
  );
}

export async function dispatchEngineLoginWorkflow(input: {
  readonly challengeHex: string | undefined;
  readonly claimToken: string;
  readonly client: EngineClient;
  readonly signingFingerprint: string | null;
  readonly signingKeyPair: Tearleads["identity"]["signingKeyPair"];
  readonly twoFactor: EngineRemoteTwoFactorInput | undefined;
  readonly twoFactorDeviceToken: string | null;
  readonly useEnrolled: boolean;
  readonly userId: string | null;
}): Promise<Readonly<Record<string, unknown>> | null> {
  const shared = {
    ...(input.challengeHex ? { challengeHex: input.challengeHex } : {}),
    claimToken: input.claimToken,
    installSession: true,
    operation: "login" as const,
    ...(input.twoFactor ? { twoFactor: input.twoFactor } : {}),
    ...(input.twoFactorDeviceToken
      ? { twoFactorDeviceToken: input.twoFactorDeviceToken }
      : {}),
    ...(input.userId ? { userId: input.userId } : {}),
  };
  if (input.useEnrolled) {
    return runEngineRemoteAuthWorkflow(input.client, {
      ...shared,
      ...(input.signingFingerprint
        ? { rootSigningKeyFingerprint: input.signingFingerprint }
        : {}),
      useEnrolledDeviceKey: true,
    });
  }
  if (!input.signingKeyPair) {
    return null;
  }
  return runEngineRemoteAuthWorkflow(input.client, {
    ...shared,
    signingPublicKeyBase64: bytesToBase64(
      input.signingKeyPair.signingPublicKey,
    ),
    signingSecretKeyBase64: bytesToBase64(
      input.signingKeyPair.signingPrivateKey,
    ),
    useEnrolledDeviceKey: false,
  });
}

/** The API's answer to a sign-in with a key that belongs to no account. */
const UNKNOWN_SIGN_IN_KEY = "Unknown fingerprint";

/**
 * Whether a failed sign-in means that this install's device is no longer
 * registered: the engine knows of its removal, or the API does not know its key.
 * Any other 404, such as a proxy's, says nothing about the device.
 */
export function signInRefusalOf(
  error: unknown,
  mode: "enrolled" | "root",
): "device_removed" | null {
  if (!(error instanceof EngineRemoteWorkflowError)) return null;
  const unknownDevice =
    mode === "enrolled" &&
    error.status === 404 &&
    error.message === UNKNOWN_SIGN_IN_KEY;
  return error.errorCode === "device_removed" || unknownDevice
    ? "device_removed"
    : null;
}

/** Signs in again, with the key that `keyResolution` names and no second factor. */
export async function runEngineRenewalLogin(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly identitySnapshot: Tearleads["identity"]["snapshot"];
  readonly keyResolution: Exclude<
    EngineLoginKeyResolution,
    { mode: "refused" }
  >;
  readonly twoFactorDeviceToken: string | null;
}): Promise<
  | { readonly data: Readonly<Record<string, unknown>>; readonly ok: true }
  | {
      readonly error?: unknown;
      readonly ok: false;
      readonly signInRefusal?: "device_removed" | null | undefined;
    }
> {
  try {
    await ensureUnauthenticatedEngineSyncActive(
      input.client,
      input.apiBaseUrl,
      input.identitySnapshot.signingFingerprint,
    );
    const data = await dispatchEngineLoginWorkflow({
      challengeHex: undefined,
      claimToken: generateEngineClaimToken(),
      client: input.client,
      signingFingerprint: input.identitySnapshot.signingFingerprint,
      signingKeyPair: input.identitySnapshot.signingKeyPair,
      twoFactor: undefined,
      twoFactorDeviceToken: input.twoFactorDeviceToken,
      useEnrolled: input.keyResolution.mode === "enrolled",
      userId: input.keyResolution.userId,
    });
    return data ? { data, ok: true } : { ok: false };
  } catch (error: unknown) {
    return {
      error,
      ok: false,
      signInRefusal: signInRefusalOf(error, input.keyResolution.mode),
    };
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
      keyResolution: {
        mode: "enrolled",
        userId: readNonEmptyString(readRecordField(data, "userId")),
      },
      twoFactorDeviceToken,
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
