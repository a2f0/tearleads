import type { EngineRemoteTwoFactorInput } from "@tearleads/core/engine-wasm";
import type { SessionSignInRefusal } from "../../client/session/sessionTypes";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readTextField,
  runEngineRemoteAuthWorkflow,
} from "../engineRemoteWorkflow";
import {
  endEngineSignIn,
  ensureUnauthenticatedEngineSyncActive,
  mapDeviceDescriptorInput,
} from "./engineAuthSessionHelpers";
import {
  ensureEngineRootIdentity,
  retryOnceOnStaleEngineRootIdentity,
} from "./engineOpenIdentity";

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
 * Ends the engine's sign-in as soon as the user leaves it. It would add this install to
 * the account otherwise. If somebody has signed in meanwhile, their session stays.
 */
function endSignInOnceLeft(input: EngineSignIn): () => void {
  const { client, isCurrent, tearleads } = input;
  let ended = false;
  const check = () => {
    if (ended || isCurrent() || tearleads.session.isAuthenticated) return;
    ended = true;
    endEngineSignIn(client);
  };
  const stopSession = tearleads.session.subscribe(check);
  const stopIdentity = tearleads.identity.subscribe(check);
  return () => {
    stopSession();
    stopIdentity();
  };
}

/**
 * Starts a workflow with the engine's sync signed out and the root keys of
 * `identity` open, where it has any. Nothing starts once `isCurrent` says no.
 */
export function startSignedOutWithRootKeys(
  client: EngineClient,
  apiBaseUrl: string,
  identity: Tearleads["identity"]["snapshot"],
  isCurrent: () => boolean,
) {
  return {
    beforeStart: async () => {
      if (!isCurrent()) return;
      await ensureUnauthenticatedEngineSyncActive(
        client,
        apiBaseUrl,
        identity.signingFingerprint,
      );
      if (!isCurrent()) return;
      await ensureEngineRootIdentity(client, identity, isCurrent);
    },
    mayStart: isCurrent,
  };
}

export interface EngineSignIn {
  readonly addDevice?: boolean | undefined;
  readonly apiBaseUrl: string;
  readonly challengeHex?: string | undefined;
  readonly client: EngineClient;
  /** Whether the user still wants it. */
  readonly isCurrent: () => boolean;
  readonly tearleads: Tearleads;
  readonly twoFactor?: EngineRemoteTwoFactorInput | undefined;
  readonly userId: string | null;
}

/**
 * Signs in through the engine. When this install holds root keys, ensures they
 * are held in the active engine (`openIdentity`) once and names the identity by
 * fingerprint. The engine decides by its stored device whether the root key may
 * be used, and adds this install to the account's devices if it was.
 */
export async function signInWithEngine(
  input: EngineSignIn,
): Promise<Readonly<Record<string, unknown>>> {
  const { client, tearleads } = input;
  const identitySnapshot = tearleads.identity.snapshot;
  const { signingFingerprint } = identitySnapshot;
  const hasRootKeys = Boolean(
    identitySnapshot.signingKeyPair && identitySnapshot.encapsulationKeyPair,
  );
  const { twoFactorDeviceToken } = tearleads.session.snapshot;
  const descriptor = hasRootKeys
    ? await tearleads.detectDeviceDescriptor?.()
    : null;
  const deviceDescriptor = mapDeviceDescriptorInput(descriptor);
  let stopWatching: (() => void) | undefined;
  let started = false;
  try {
    const startLogin = () =>
      runEngineRemoteAuthWorkflow(
        client,
        {
          addDevice: input.addDevice === true,
          ...(input.challengeHex ? { challengeHex: input.challengeHex } : {}),
          claimToken: generateEngineClaimToken(),
          ...(deviceDescriptor ? { deviceDescriptor } : {}),
          installSession: true,
          operation: "login",
          ...(signingFingerprint
            ? { rootSigningKeyFingerprint: signingFingerprint }
            : {}),
          ...(hasRootKeys ? { useOpenRootIdentity: true } : {}),
          ...(input.twoFactor ? { twoFactor: input.twoFactor } : {}),
          ...(twoFactorDeviceToken ? { twoFactorDeviceToken } : {}),
          ...(input.userId ? { userId: input.userId } : {}),
        },
        {
          ...startSignedOutWithRootKeys(
            client,
            input.apiBaseUrl,
            identitySnapshot,
            () => input.isCurrent(),
          ),
          onStarted: () => {
            started = true;
            stopWatching ??= endSignInOnceLeft(input);
            if (!input.isCurrent() && !tearleads.session.isAuthenticated) {
              stopWatching();
              endEngineSignIn(client);
            }
          },
        },
      );
    const data = hasRootKeys
      ? await retryOnceOnStaleEngineRootIdentity(client, startLogin, () =>
          input.isCurrent(),
        )
      : await startLogin();
    const enrollmentError = readTextField(data, "enrollmentError");
    if (enrollmentError) {
      tearleads.logError(
        "Failed to enroll device after sign-in",
        new Error(enrollmentError),
      );
    }
    return data;
  } catch (error: unknown) {
    if (
      started &&
      !(error instanceof EngineRemoteWorkflowError) &&
      !tearleads.session.isAuthenticated
    ) {
      endEngineSignIn(client);
    }
    throw error;
  } finally {
    stopWatching?.();
  }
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
