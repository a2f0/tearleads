import type { EngineRemoteTwoFactorInput } from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import type {
  EngineShellSessionRenewalResult,
  SessionSnapshot,
} from "../../client";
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
  buildRootKeysFromIdentity,
  ensureUnauthenticatedEngineSyncActive,
} from "./engineAuthSessionHelpers";
import {
  clearDeferredEnrollmentNeeded,
  reportDeferredEnrollmentNeeded,
} from "./engineEnrollmentRetryBus";
import { isRetryableEnrollmentError } from "./engineEnrollmentRetryMachine";
import {
  buildRenewedSessionContext,
  settleEngineRenewal,
} from "./engineSessionRenewal";

const rootLoginEnrollmentInFlight = new WeakMap<EngineClient, Promise<void>>();

export type EngineLoginKeyResolution =
  | { readonly mode: "enrolled"; readonly userId: string | null }
  | { readonly mode: "root"; readonly userId: string | null }
  | {
      readonly mode: "refused";
      readonly reason?: "device_removed" | undefined;
    };

async function resolveBoundUserIdStrictly(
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
  allowRootFallback: boolean,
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
    return allowRootFallback
      ? { mode: "root", userId: userId || null }
      : { mode: "refused" };
  } catch {
    return { mode: "refused" };
  }
}

/**
 * Resolves whether engine login must use the enrolled device key, may use the
 * root key, or must fail closed — matching `installDeviceHooks.ts` /
 * `sessionDeviceSignIn.ts` (#3580). A missing trust domain, an unreachable
 * binding/enrollment lookup, or a `removed` enrollment NEVER falls back to
 * signing with the root key.
 */
export async function resolveEngineLoginKey(
  client: EngineClient,
  apiBaseUrl: string,
  tearleads: Tearleads,
  hasRegistrationChallenge: boolean,
): Promise<EngineLoginKeyResolution> {
  const { signingKeyPair } = tearleads.identity;
  if (hasRegistrationChallenge) {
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
      false,
    );
  }
  if (!bound.userId) return { mode: "root", userId: null };
  return resolveDeviceEnrollmentMode(
    client,
    identityTrustDomain,
    bound.userId,
    true,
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

async function runEngineRenewalLogin(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly identitySnapshot: Tearleads["identity"]["snapshot"];
  readonly keyResolution: Exclude<
    EngineLoginKeyResolution,
    { mode: "refused" }
  >;
  readonly previous: SessionSnapshot;
}): Promise<
  | { readonly data: Readonly<Record<string, unknown>>; readonly ok: true }
  | {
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
      twoFactorDeviceToken: input.previous.twoFactorDeviceToken,
      useEnrolled: input.keyResolution.mode === "enrolled",
      userId: input.keyResolution.userId,
    });
    return data ? { data, ok: true } : { ok: false };
  } catch (error: unknown) {
    const removed =
      error instanceof EngineRemoteWorkflowError &&
      error.errorCode === "device_removed";
    return {
      ok: false,
      signInRefusal: removed ? "device_removed" : null,
    };
  }
}

/**
 * Replaces the active session after the server refused it: collects the one the
 * Rust engine already renewed, or else signs in through it. Returns the replacement
 * session context so `EngineShellSession.renewExpired` can commit a `"renewal"`
 * without triggering a session-replacement boundary.
 */
export async function renewSessionViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
): Promise<EngineShellSessionRenewalResult | null> {
  const identitySnapshot = tearleads.identity.snapshot;
  const previous = tearleads.session.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  const isCurrent = () =>
    sameSignIn() && tearleads.identity.snapshot === identitySnapshot;
  if (!previous.authToken) {
    return { status: "refused" };
  }
  // Signing in would revoke a renewal that this host has adopted meanwhile.
  const needsSignIn = () =>
    isCurrent() && tearleads.session.authToken === previous.authToken;
  const settledByEngine = await settleEngineRenewal(client, tearleads);
  if (!needsSignIn()) {
    return null;
  }
  if (settledByEngine) {
    return settledByEngine;
  }
  const keyResolution = await resolveEngineLoginKey(
    client,
    apiBaseUrl,
    tearleads,
    false,
  );
  if (!needsSignIn()) {
    return null;
  }
  if (keyResolution.mode === "refused") {
    return {
      signInRefusal:
        keyResolution.reason === "device_removed" ? "device_removed" : null,
      status: "refused",
    };
  }
  // The engine may still renew before this sign-in gets its turn. Both work:
  // the later one replaces the other, at the cost of one more sign-in.
  const login = await runEngineRenewalLogin({
    apiBaseUrl,
    client,
    identitySnapshot,
    keyResolution,
    previous,
  });
  if (!isCurrent()) {
    return null;
  }
  if (!login.ok) {
    return { signInRefusal: login.signInRefusal ?? null, status: "refused" };
  }
  const context = buildRenewedSessionContext(previous, login.data);
  if (!context) {
    return { status: "refused" };
  }
  if (keyResolution.mode === "root") {
    await ensureRootLoginDeviceEnrolled({
      apiBaseUrl,
      client,
      data: login.data,
      signingFingerprint: identitySnapshot.signingFingerprint,
      tearleads,
    }).catch((error: unknown) => {
      tearleads.logError(
        "Failed to enroll device after session renewal",
        error,
      );
    });
    if (!isCurrent()) {
      return null;
    }
  }
  return { context, status: "renewed" };
}

function isEnrollmentCurrentForLogin(
  enrollment: {
    readonly chainStateHash: string;
    readonly chainVersion: number;
  },
  serverHeadHash: string | null,
  serverHeadVersion: number | null,
): boolean {
  if (!serverHeadHash) return true;
  if (enrollment.chainStateHash !== serverHeadHash) return false;
  return (
    serverHeadVersion === null || enrollment.chainVersion === serverHeadVersion
  );
}

async function runRootDeviceEnrollment(input: {
  readonly apiOrigin: string;
  readonly client: EngineClient;
  readonly enrolledDeviceId: string | null;
  readonly rootKeys: NonNullable<ReturnType<typeof buildRootKeysFromIdentity>>;
  readonly serverHeadHash: string | null;
  readonly serverHeadVersion: number | null;
  readonly signingFingerprint: string | null;
  readonly tearleads: Tearleads;
  readonly token: string;
  readonly userId: string;
}): Promise<void> {
  const { apiOrigin, client, rootKeys, token, userId } = input;
  try {
    await runEngineSyncStart(client, async () => {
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
    await runEngineRemoteAuthWorkflow(client, {
      operation: "enrollDevice",
      rootKeys,
      userId,
    });
    clearDeferredEnrollmentNeeded(client, userId);
  } catch (error: unknown) {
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

/**
 * Enrolls the local install on the user's device chain after a root-key login
 * (for example, signing back in after wiping local data) so Rust SQLite holds
 * the enrolled device keys and unwrapped user key epochs before live sync and
 * system bootstrap start.
 */
export async function ensureRootLoginDeviceEnrolled(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly data: Readonly<Record<string, unknown>>;
  readonly signingFingerprint: string | null;
  readonly tearleads: Tearleads;
}): Promise<void> {
  const apiOrigin = resolveCanonicalApiOrigin(input.apiBaseUrl);
  const userId = readNonEmptyString(readRecordField(input.data, "userId"));
  const token = readNonEmptyString(readRecordField(input.data, "token"));
  const rootKeys = buildRootKeysFromIdentity(input.tearleads.identity);
  if (!apiOrigin || !userId || !token || !rootKeys) return;
  const inFlight = rootLoginEnrollmentInFlight.get(input.client);
  if (inFlight) return inFlight;

  const run = (async () => {
    const existing = await input.client
      .dispatch({
        identityTrustDomain: apiOrigin,
        method: "getDeviceEnrollment",
        userId,
      })
      .catch(() => null);
    const enrollment =
      existing?.kind === "deviceEnrollment" ? existing.enrollment : null;
    if (enrollment?.status === "removed") {
      clearDeferredEnrollmentNeeded(input.client, userId);
      return;
    }
    const serverHeadHash = readNonEmptyString(
      readRecordField(input.data, "userDeviceHeadStateHash"),
    );
    const rawVersion = readRecordField(input.data, "userDeviceHeadVersion");
    const serverHeadVersion =
      typeof rawVersion === "number" ? rawVersion : null;
    if (
      enrollment?.status === "enrolled" &&
      isEnrollmentCurrentForLogin(enrollment, serverHeadHash, serverHeadVersion)
    ) {
      clearDeferredEnrollmentNeeded(input.client, userId);
      return;
    }
    await runRootDeviceEnrollment({
      apiOrigin,
      client: input.client,
      enrolledDeviceId:
        enrollment?.status === "enrolled" ? enrollment.deviceId : null,
      rootKeys,
      serverHeadHash,
      serverHeadVersion,
      signingFingerprint: input.signingFingerprint,
      tearleads: input.tearleads,
      token,
      userId,
    });
  })().finally(() => {
    if (rootLoginEnrollmentInFlight.get(input.client) === run) {
      rootLoginEnrollmentInFlight.delete(input.client);
    }
  });
  rootLoginEnrollmentInFlight.set(input.client, run);
  return run;
}
