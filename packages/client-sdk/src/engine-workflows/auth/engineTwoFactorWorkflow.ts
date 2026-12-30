import { bytesToBase64 } from "@tearleads/encoding";
import {
  type TwoFactorAnswer,
  TwoFactorRequestError,
  type TwoFactorSetup,
  type TwoFactorStatus,
} from "../../client/twoFactor/twoFactorTypes";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "../engineRemoteWorkflow";
import { ensureAuthenticatedEngineSyncSession } from "./engineAuthSessionHelpers";
import {
  resolveRootSigningFingerprint,
  runWithOptionalEngineRootIdentity,
} from "./engineOpenIdentity";

function mapTwoFactorWorkflowError(error: unknown): never {
  if (error instanceof EngineRemoteWorkflowError) {
    throw new TwoFactorRequestError(
      error.message,
      error.errorCode,
      error.status ?? 0,
    );
  }
  throw error;
}

function parseTwoFactorStatus(
  data: Readonly<Record<string, unknown>>,
): TwoFactorStatus {
  const requiredOrgIds = readRecordField(data, "requiredByOrganizationIds");
  const recoveryCodesRemaining = readRecordField(
    data,
    "recoveryCodesRemaining",
  );
  return {
    enabled: readRecordField(data, "enabled") === true,
    recoveryCodesRemaining:
      typeof recoveryCodesRemaining === "number" ? recoveryCodesRemaining : 0,
    requiredByOrganizationIds: Array.isArray(requiredOrgIds)
      ? requiredOrgIds.filter((id): id is string => typeof id === "string")
      : [],
    sessionVerified: readRecordField(data, "sessionVerified") === true,
  };
}

export interface EngineTwoFactorSetupResult {
  readonly setup: TwoFactorSetup;
  readonly setupChallenge: string;
}

/** What signs the engine in before a read that may come before sync has started. */
interface EngineReadSignIn {
  readonly apiBaseUrl: string | undefined;
  readonly tearleads: Tearleads;
}

interface TwoFactorStatusCacheEntry {
  authToken: string;
  readonly listeners: Set<() => void>;
  pending?: Promise<TwoFactorStatus> | undefined;
  status?: TwoFactorStatus | undefined;
}
const twoFactorStatusCache = new WeakMap<
  EngineClient,
  TwoFactorStatusCacheEntry
>();

function getTwoFactorCacheEntry(
  client: EngineClient,
): TwoFactorStatusCacheEntry {
  const existing = twoFactorStatusCache.get(client);
  if (existing) return existing;
  const created: TwoFactorStatusCacheEntry = {
    authToken: "",
    listeners: new Set(),
  };
  twoFactorStatusCache.set(client, created);
  return created;
}

function notifyTwoFactorCache(
  client: EngineClient,
  nextStatus?: TwoFactorStatus,
): void {
  const entry = twoFactorStatusCache.get(client);
  if (!entry) return;
  entry.pending = undefined;
  entry.status = nextStatus;
  for (const listener of Array.from(entry.listeners)) listener();
}

export function readCachedEngineTwoFactorStatus(
  client: EngineClient,
  authToken: string,
): TwoFactorStatus | null {
  const entry = twoFactorStatusCache.get(client);
  return entry && entry.authToken === authToken ? (entry.status ?? null) : null;
}

export function subscribeEngineTwoFactorStatus(
  client: EngineClient,
  listener: () => void,
): () => void {
  const entry = getTwoFactorCacheEntry(client);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

/**
 * Reads the status once per engine and session token. The rest is as for
 * `getEngineTwoFactorStatus`. A refusal is not kept, nor is an answer that a
 * later token or a change to two-factor has overtaken.
 */
export function getCachedEngineTwoFactorStatus(
  client: EngineClient,
  authToken: string,
  signIn?: EngineReadSignIn,
): Promise<TwoFactorStatus> {
  const entry = getTwoFactorCacheEntry(client);
  if (entry.authToken !== authToken) {
    entry.authToken = authToken;
    entry.status = undefined;
    entry.pending = undefined;
  }
  if (entry.status) return Promise.resolve(entry.status);
  if (entry.pending) return entry.pending;
  const req = getEngineTwoFactorStatus(client, signIn).then(
    (status) => {
      if (entry.pending === req) {
        entry.status = status;
        entry.pending = undefined;
        for (const listener of Array.from(entry.listeners)) listener();
      }
      return status;
    },
    (error: unknown) => {
      if (entry.pending === req) entry.pending = undefined;
      throw error;
    },
  );
  entry.pending = req;
  return req;
}

/**
 * With `signIn`, signs the engine in first, for a caller that may ask before sync
 * has started: the engine refuses the read until then.
 */
export async function getEngineTwoFactorStatus(
  client: EngineClient,
  signIn?: EngineReadSignIn,
): Promise<TwoFactorStatus> {
  try {
    if (signIn) {
      await ensureAuthenticatedEngineSyncSession(
        client,
        signIn.apiBaseUrl,
        signIn.tearleads,
      );
    }
    const data = await runEngineRemoteAuthWorkflow(client, {
      operation: "twoFactorStatus",
    });
    return parseTwoFactorStatus(data);
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}

interface RootSigningProof {
  readonly rootSigningKeyFingerprint: string;
  readonly rootSigningPublicKeyBase64: string;
}

async function runRootSignedTwoFactorWorkflow(
  client: EngineClient,
  tearleads: Tearleads,
  identitySnapshot: Tearleads["identity"]["snapshot"],
  buildRequest: (
    rootSigning: RootSigningProof,
    claimToken: string,
  ) =>
    | {
        readonly claimToken: string;
        readonly operation: "twoFactorSetup";
        readonly rootSigningKeyFingerprint: string;
        readonly rootSigningPublicKeyBase64: string;
      }
    | {
        readonly claimToken: string;
        readonly operation: "twoFactorEnable";
        readonly rememberDevice: boolean;
        readonly rootSigningKeyFingerprint: string;
        readonly rootSigningPublicKeyBase64: string;
        readonly setupChallenge: string;
        readonly totpCode: string;
      },
): Promise<Readonly<Record<string, unknown>>> {
  const signingKeyPair = identitySnapshot.signingKeyPair;
  const rootSigningKeyFingerprint =
    await resolveRootSigningFingerprint(identitySnapshot);
  if (!signingKeyPair || !rootSigningKeyFingerprint) {
    throw new TwoFactorRequestError(
      "Two-factor setup requires the account root signing key.",
      "two_factor_root_key_required",
      403,
    );
  }
  const request = buildRequest(
    {
      rootSigningKeyFingerprint,
      rootSigningPublicKeyBase64: bytesToBase64(
        signingKeyPair.signingPublicKey,
      ),
    },
    generateEngineClaimToken(),
  );
  return runWithOptionalEngineRootIdentity(
    client,
    identitySnapshot,
    true,
    () => tearleads.identity.snapshot === identitySnapshot,
    (hooks) => runEngineRemoteAuthWorkflow(client, request, hooks),
  );
}

function parseRecoveryCodes(data: Readonly<Record<string, unknown>>): string[] {
  const recoveryCodes = readRecordField(data, "recoveryCodes");
  return Array.isArray(recoveryCodes)
    ? recoveryCodes.filter((c): c is string => typeof c === "string")
    : [];
}

export async function beginEngineTwoFactorSetup(
  client: EngineClient,
  tearleads: Tearleads,
): Promise<EngineTwoFactorSetupResult> {
  const identitySnapshot = tearleads.identity.snapshot;
  try {
    const data = await runRootSignedTwoFactorWorkflow(
      client,
      tearleads,
      identitySnapshot,
      (rootSigning, claimToken) => ({
        claimToken,
        operation: "twoFactorSetup",
        ...rootSigning,
      }),
    );
    return {
      setup: {
        otpauthUri:
          readNonEmptyString(readRecordField(data, "otpauthUri")) ?? "",
        secret: readNonEmptyString(readRecordField(data, "secret")) ?? "",
      },
      setupChallenge:
        readNonEmptyString(readRecordField(data, "setupChallenge")) ?? "",
    };
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}

export async function enableEngineTwoFactor(
  client: EngineClient,
  tearleads: Tearleads,
  input: {
    readonly code: string;
    readonly rememberDevice: boolean;
    readonly setupChallenge: string;
  },
): Promise<string[]> {
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  try {
    const data = await runRootSignedTwoFactorWorkflow(
      client,
      tearleads,
      identitySnapshot,
      (rootSigning, claimToken) => ({
        claimToken,
        operation: "twoFactorEnable",
        rememberDevice: input.rememberDevice,
        ...rootSigning,
        setupChallenge: input.setupChallenge,
        totpCode: input.code,
      }),
    );
    const deviceToken = readNonEmptyString(
      readRecordField(data, "deviceToken"),
    );
    if (
      deviceToken &&
      sameSignIn() &&
      tearleads.identity.snapshot === identitySnapshot
    ) {
      tearleads.session.setContext({ twoFactorDeviceToken: deviceToken });
    }
    notifyTwoFactorCache(client);
    // Turning on two-factor verifies the live session in place (no credential
    // reinstall needed), so wake any folder writes parked behind
    // `two_factor_required` and clear lane backoff now.
    void client
      .dispatch({ method: "syncNow", resetBackoff: true })
      .catch(() => undefined);
    return parseRecoveryCodes(data);
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}

export async function disableEngineTwoFactor(
  client: EngineClient,
  tearleads: Tearleads,
  answer: TwoFactorAnswer,
): Promise<TwoFactorStatus> {
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  try {
    const data = await runEngineRemoteAuthWorkflow(client, {
      code: answer.code,
      method: answer.method,
      operation: "twoFactorDisable",
    });
    if (sameSignIn() && tearleads.identity.snapshot === identitySnapshot) {
      tearleads.session.setContext({ twoFactorDeviceToken: null });
    }
    const status = parseTwoFactorStatus(data);
    notifyTwoFactorCache(client, status);
    return status;
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}

export async function regenerateEngineTwoFactorRecoveryCodes(
  client: EngineClient,
  answer: TwoFactorAnswer,
): Promise<string[]> {
  const claimToken = generateEngineClaimToken();
  try {
    const data = await runEngineRemoteAuthWorkflow(client, {
      claimToken,
      code: answer.code,
      method: answer.method,
      operation: "twoFactorRegenerateRecoveryCodes",
    });
    notifyTwoFactorCache(client);
    return parseRecoveryCodes(data);
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}
