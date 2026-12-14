import {
  createDocumentSignerDeviceId,
  DOCUMENTS_APP_KIND,
  type EngineClient,
  type Tearleads,
} from "@tearleads/client-sdk";
import { buildRootKeysFromIdentity } from "./engineAuthSessionHelpers";
import { resolveCanonicalApiOrigin } from "./engineLiveSyncCredentials";
import {
  enqueueClientWorkflow,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "./engineRemoteWorkflow";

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
      return { mode: "enrolled", userId };
    }
    return allowRootFallback ? { mode: "root", userId } : { mode: "refused" };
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
    if (!bound.userId) return { mode: "refused" };
    return resolveDeviceEnrollmentMode(
      client,
      identityTrustDomain,
      bound.userId,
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
  if (!apiOrigin || !userId || !token || !rootKeys) {
    return;
  }
  const inFlight = rootLoginEnrollmentInFlight.get(input.client);
  if (inFlight) {
    return inFlight;
  }
  const run = (async () => {
    const existing = await input.client
      .dispatch({
        identityTrustDomain: apiOrigin,
        method: "getDeviceEnrollment",
        userId,
      })
      .catch(() => null);
    if (
      existing?.kind === "deviceEnrollment" &&
      existing.enrollment?.status === "enrolled"
    ) {
      return;
    }
    await enqueueClientWorkflow(input.client, async () => {
      await input.client.dispatch({
        config: {
          apiOrigin,
          appKind: DOCUMENTS_APP_KIND,
          deviceId: input.signingFingerprint
            ? createDocumentSignerDeviceId(input.signingFingerprint)
            : "root-device",
          userId,
        },
        initialCrawl: false,
        method: "syncStart",
        session: {
          issuedAtMs: Date.now(),
          token,
          userId,
        },
      });
    });
    await runEngineRemoteAuthWorkflow(input.client, {
      operation: "enrollDevice",
      rootKeys,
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
