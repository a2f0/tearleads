import type { ApiClient } from "@tearleads/api-client";
import {
  type AuthoredUserDeviceState,
  authorUserDeviceState,
  createIdentitySeedPhraseFromEntropy,
  generateIdentityKeyPairsFromSeedPhrase,
  type UserDeviceChainProgress,
  type UserDeviceKeys,
  type UserDeviceStateBundle,
  type UserDeviceStateLink,
  userDeviceStateCheckpoint,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import { saveUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import type { IdentitySnapshot, RootPublicIdentity } from "../identity";
import type { DeviceRecoveryDependencies } from "./deviceRecovery";
import type { Session } from "./sessionTypes";

const TRUST_DOMAIN = "https://api.example.test";

export function emptyIdentitySnapshot(): IdentitySnapshot {
  return {
    encapsulationKeyPair: null,
    rootIdentity: null,
    seedPhrase: null,
    signingFingerprint: null,
    signingKeyPair: null,
  };
}

/** A signed-out session, holding `authToken` when one is given. */
export function signedOutSession(authToken: string | null = null): Session {
  return {
    authToken,
    organizationId: null,
    snapshot: { twoFactorDeviceToken: null },
    userId: null,
  } as unknown as Session;
}

/** Recovery into a ready database with no identity; tests override the rest. */
export function recoveryDependencies(
  execSql: ExecSql,
  overrides: Partial<DeviceRecoveryDependencies> = {},
): DeviceRecoveryDependencies {
  return {
    api: {} as ApiClient,
    commitAuthenticatedSession: async () => undefined,
    database: { execSql, id: "db-1", status: "ready" },
    identity: { snapshot: emptyIdentitySnapshot() },
    identityTrustDomain: TRUST_DOMAIN,
    pinLocalUserIdentity: async () => undefined,
    reportSecurityIncident: async () => undefined,
    session: () => signedOutSession(),
    ...overrides,
  };
}

/** An identity that takes the device-backed root recovery installs. */
export function createDeviceBackedIdentity() {
  let snapshot = emptyIdentitySnapshot();
  return {
    destroy: () => {
      snapshot = emptyIdentitySnapshot();
    },
    setDeviceBackedIdentity: async (rootIdentity: RootPublicIdentity) => {
      snapshot = {
        ...emptyIdentitySnapshot(),
        rootIdentity,
        signingFingerprint: rootIdentity.signingFingerprint,
      };
      return snapshot;
    },
    get snapshot() {
      return snapshot;
    },
  };
}

export function seedPhraseFromByte(seedByte: number): string {
  return createIdentitySeedPhraseFromEntropy(new Uint8Array(32).fill(seedByte));
}

/** The account a seed byte derives, authoring its device chain as root. */
export async function createRecoveryAccount(seedByte: number, userId: string) {
  const seedPhrase = seedPhraseFromByte(seedByte);
  const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  const identity = {
    rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
    rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
    userId,
  };
  const author = (input: {
    readonly addDevices?: readonly UserDeviceKeys[];
    readonly keyEpochSecrets: Uint8Array[];
    readonly progress: UserDeviceChainProgress | null;
    readonly removeDeviceIds?: string[];
    readonly signedAt: string;
  }) =>
    authorUserDeviceState({
      addDevices: (input.addDevices ?? []).map((device) => ({
        deviceId: device.deviceId,
        descriptor: null,
        encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
        label: null,
        signingPublicKey: device.signingKeyPair.signingPublicKey,
      })),
      identity,
      keyEpochSecrets: input.keyEpochSecrets,
      progress: input.progress,
      removeDeviceIds: input.removeDeviceIds ?? [],
      signedAt: input.signedAt,
      signer: {
        kind: "root",
        signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
      },
    });
  return {
    author,
    identity,
    seedPhrase,
    trustDomain: TRUST_DOMAIN,
    userId,
  };
}

export type RecoveryAccount = Awaited<ReturnType<typeof createRecoveryAccount>>;

/** Stores `device` as the local enrollment, then marks it removed if asked. */
export async function seedLocalEnrollment(
  execSql: ExecSql,
  account: RecoveryAccount,
  input: {
    readonly device: UserDeviceKeys;
    readonly epochSecret: Uint8Array;
    readonly progress: UserDeviceChainProgress;
    readonly removed?: boolean;
  },
): Promise<void> {
  const scope = { identityTrustDomain: TRUST_DOMAIN, userId: account.userId };
  await saveUserDeviceEnrollment(
    execSql,
    scope,
    {
      checkpoint: userDeviceStateCheckpoint(input.progress),
      deviceId: input.device.deviceId,
      encapsulationKeyPair: input.device.encapsulationKeyPair,
      keyEpochSecrets: [input.epochSecret],
      signingKeyPair: input.device.signingKeyPair,
      status: "enrolled",
    },
    () => undefined,
  );
  if (!input.removed) return;
  await saveUserDeviceEnrollment(
    execSql,
    scope,
    { deviceId: input.device.deviceId, status: "removed" },
    () => undefined,
  );
}

/** A successful sign-in to `userId` that returns `token`. */
export function authenticatedAs(
  userId: string,
  token: string,
  wsTicket = "ws-1",
) {
  return {
    authenticated: true,
    isRoot: false,
    organizationId: "org-1",
    rootContainerId: "root-1",
    token,
    userId,
    wsTicket,
  };
}

/**
 * A server holding the account's chain at `latest`. Each commit is verified
 * against the root and appended, or refused with `refuseCommit` when given.
 */
export function createChainServer(
  account: RecoveryAccount,
  latest: AuthoredUserDeviceState,
  links: UserDeviceStateLink[],
  options: { readonly refuseCommit?: string } = {},
) {
  const { userId } = account;
  let latestBundle: UserDeviceStateBundle = latest.bundle;
  let latestProgress = latest.progress;
  const state = { commits: 0, keyReads: 0, revocations: [] as string[] };
  const head = () => {
    const checkpoint = userDeviceStateCheckpoint(latestProgress);
    return {
      stateHash: checkpoint.stateHash,
      userId,
      version: checkpoint.version,
    };
  };
  const api = {
    commitUserDeviceStateResult: async (bundle: UserDeviceStateBundle) => {
      state.commits += 1;
      if (options.refuseCommit !== undefined) {
        throw new Error(options.refuseCommit);
      }
      latestBundle = bundle;
      links.push(bundle.link);
      const verified = await verifyUserDeviceChain({
        identity: account.identity,
        links,
      });
      if (!verified.ok) throw verified.error;
      latestProgress = verified.value;
      return { data: { head: head() }, ok: true as const, status: 200 };
    },
    getUserDeviceChainResult: async () => ({
      data: { head: head(), links: [...links] },
      ok: true as const,
      status: 200,
    }),
    getUserDeviceKeysResult: async () => {
      state.keyReads += 1;
      return {
        data: {
          head: head(),
          keyEnvelopes: latestBundle.keyEnvelopes,
          sealedUserKeyring: latestBundle.sealedUserKeyring,
        },
        ok: true as const,
        status: 200,
      };
    },
    logout: async (token?: string) => {
      if (token) state.revocations.push(token);
      return { message: "ok" };
    },
    setAuthToken: () => undefined,
  };
  return { api, links, state };
}
