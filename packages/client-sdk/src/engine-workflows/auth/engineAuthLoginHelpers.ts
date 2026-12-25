import type { EngineRemoteTwoFactorInput } from "@tearleads/core/engine-wasm";
import type { SessionSignInRefusal } from "../../client/session/sessionTypes";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "../engineRemoteWorkflow";
import {
  buildRootKeysFromIdentity,
  endEngineSignIn,
  ensureUnauthenticatedEngineSyncActive,
  mapDeviceDescriptorInput,
} from "./engineAuthSessionHelpers";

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
 * Signs in through the engine. It gets the root keys whenever this install holds them. By
 * the device that it has stored, it decides whether they may be used, and it adds this
 * install to the account's devices if they were.
 */
export async function signInWithEngine(
  input: EngineSignIn,
): Promise<Readonly<Record<string, unknown>>> {
  const { client, tearleads } = input;
  const { signingFingerprint } = tearleads.identity;
  const rootKeys = buildRootKeysFromIdentity(tearleads.identity);
  const { twoFactorDeviceToken } = tearleads.session.snapshot;
  const descriptor = rootKeys
    ? await tearleads.detectDeviceDescriptor?.()
    : null;
  const deviceDescriptor = mapDeviceDescriptorInput(descriptor);
  let stopWatching: (() => void) | undefined;
  let started = false;
  try {
    const data = await runEngineRemoteAuthWorkflow(
      client,
      {
        addDevice: input.addDevice === true,
        ...(input.challengeHex ? { challengeHex: input.challengeHex } : {}),
        claimToken: generateEngineClaimToken(),
        ...(deviceDescriptor ? { deviceDescriptor } : {}),
        installSession: true,
        operation: "login",
        ...(rootKeys ? { rootKeys } : {}),
        ...(signingFingerprint
          ? { rootSigningKeyFingerprint: signingFingerprint }
          : {}),
        ...(input.twoFactor ? { twoFactor: input.twoFactor } : {}),
        ...(twoFactorDeviceToken ? { twoFactorDeviceToken } : {}),
        ...(input.userId ? { userId: input.userId } : {}),
      },
      {
        beforeStart: async () => {
          if (!input.isCurrent()) return;
          await ensureUnauthenticatedEngineSyncActive(
            client,
            input.apiBaseUrl,
            signingFingerprint,
          );
        },
        mayStart: () => input.isCurrent(),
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
    const enrollmentError = readNonEmptyString(
      readRecordField(data, "enrollmentError"),
    );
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
