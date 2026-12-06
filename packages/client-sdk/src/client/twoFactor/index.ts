import type { ApiClient, RequestResult } from "@tearleads/api-client";
import {
  type SigningKeyPair,
  sign,
  toFingerprint,
  twoFactorEnableSigningBytes,
  twoFactorSetupSigningBytes,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  TWO_FACTOR_ERROR_CODES,
  type TwoFactorSetupResponse,
} from "@tearleads/validators/response";
import type { Identity } from "../identity";
import type { Session } from "../session/sessionTypes";
import {
  type TwoFactor,
  type TwoFactorAnswer,
  TwoFactorRequestError,
  type TwoFactorSetup,
  type TwoFactorStatus,
} from "./twoFactorTypes";

export {
  type TwoFactor,
  type TwoFactorAnswer,
  TwoFactorRequestError,
  type TwoFactorSetup,
  type TwoFactorStatus,
} from "./twoFactorTypes";

const ROOT_KEY_REQUIRED_MESSAGE =
  "Turning on two-factor authentication requires a device with your recovery phrase.";

type TwoFactorApi = Pick<
  ApiClient,
  | "beginTwoFactorSetupResult"
  | "disableTwoFactorResult"
  | "enableTwoFactorResult"
  | "getAuthOrigin"
  | "getTwoFactorStatusResult"
  | "regenerateTwoFactorRecoveryCodesResult"
  | "requestAuthChallengeResult"
>;

type TwoFactorIdentity = Pick<
  Identity,
  "signingFingerprint" | "signingKeyPair"
>;

type TwoFactorSession = Pick<
  Session,
  "captureSignIn" | "setContext" | "snapshot" | "subscribe"
>;

interface RootSigningIdentity {
  readonly fingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
}

interface PendingTwoFactorSetup {
  readonly challenge: string;
  readonly rootFingerprint: string;
  readonly stillSignedIn: () => boolean;
}

function dataOrThrow<T>(result: RequestResult<T>): T {
  if (result.ok) return result.data;
  throw new TwoFactorRequestError(
    result.message,
    result.code ?? null,
    result.status,
  );
}

async function requireRootSigningIdentity(
  identity: TwoFactorIdentity,
): Promise<RootSigningIdentity> {
  const signingKeyPair = identity.signingKeyPair;
  if (!signingKeyPair) {
    throw new TwoFactorRequestError(
      ROOT_KEY_REQUIRED_MESSAGE,
      TWO_FACTOR_ERROR_CODES.rootKeyRequired,
      403,
    );
  }
  const fingerprint =
    identity.signingFingerprint ??
    (await toFingerprint(signingKeyPair.signingPublicKey));
  return { fingerprint, signingKeyPair };
}

/**
 * Fetches a fresh root-key challenge and submits `POST /auth/two-factor/setup`.
 * Retries once with a fresh challenge when either (a) the bearer session
 * expired and renewed silently (consuming a root-key challenge) or (b) a
 * concurrent login/challenge overwrote the single-use `challenge:<fingerprint>`
 * slot (returning a transient 403 `two_factor_root_key_required`).
 */
async function requestSignedSetup(
  api: TwoFactorApi,
  session: TwoFactorSession,
  root: RootSigningIdentity,
  allowRetry: boolean,
): Promise<TwoFactorSetupResponse> {
  const startedToken = session.snapshot.authToken;
  const stillSignedIn = session.captureSignIn();
  const { challenge } = dataOrThrow(
    await api.requestAuthChallengeResult(root.fingerprint),
  );
  const rootSignature = bytesToBase64(
    sign(
      twoFactorSetupSigningBytes({
        apiOrigin: api.getAuthOrigin(),
        challengeHex: challenge,
        fingerprint: root.fingerprint,
      }),
      root.signingKeyPair.signingPrivateKey,
    ),
  );
  const result = await api.beginTwoFactorSetupResult(
    { rootSignature },
    { retryOnSessionExpired: allowRetry ? "renew-only" : false },
  );
  const renewedSession =
    !result.ok &&
    result.status === 401 &&
    stillSignedIn() &&
    session.snapshot.authToken !== null &&
    session.snapshot.authToken !== startedToken;
  const challengeRaced =
    !result.ok &&
    result.status === 403 &&
    result.code === TWO_FACTOR_ERROR_CODES.rootKeyRequired &&
    stillSignedIn();
  if (allowRetry && (renewedSession || challengeRaced)) {
    return requestSignedSetup(api, session, root, false);
  }
  return dataOrThrow(result);
}

/**
 * The last status known for the current session token. An answer to a
 * request made under an earlier token is never published for a later one.
 */
function createTwoFactorStatusStore(session: TwoFactorSession) {
  let current: TwoFactorStatus | null = null;
  let token = session.snapshot.authToken;
  let generation = 0;
  const listeners = new Set<() => void>();
  const publish = (next: TwoFactorStatus | null) => {
    current = next;
    for (const listener of listeners) listener();
  };
  session.subscribe(() => {
    if (session.snapshot.authToken === token) return;
    token = session.snapshot.authToken;
    generation += 1;
    if (current !== null) publish(null);
  });
  return {
    get generation() {
      return generation;
    },
    get snapshot() {
      return current;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Runs a status read and publishes only if no token change or mutation intervened. */
    async trackRead(
      work: () => Promise<TwoFactorStatus>,
    ): Promise<TwoFactorStatus> {
      const startedGeneration = generation;
      const startedWith = session.snapshot.authToken;
      const value = await work();
      if (
        generation === startedGeneration &&
        session.snapshot.authToken === startedWith
      ) {
        publish(value);
      }
      return value;
    },
    /** Runs a mutation, invalidating in-flight status reads before and after commit. */
    async trackMutation<T>(
      work: () => Promise<T>,
      next: (value: T, previous: TwoFactorStatus | null) => TwoFactorStatus,
    ): Promise<T> {
      const startedWith = session.snapshot.authToken;
      generation += 1;
      const value = await work();
      if (session.snapshot.authToken === startedWith) {
        generation += 1;
        publish(next(value, current));
      }
      return value;
    },
  };
}

type TwoFactorStatusStore = ReturnType<typeof createTwoFactorStatusStore>;

function createPendingSetupActions(input: {
  readonly api: TwoFactorApi;
  readonly hooks: { readonly onSessionVerified: () => void };
  readonly identity: TwoFactorIdentity;
  readonly session: TwoFactorSession;
  readonly store: TwoFactorStatusStore;
}): Pick<TwoFactor, "beginSetup" | "enable"> {
  const { api, hooks, identity, session, store } = input;
  let pending: PendingTwoFactorSetup | null = null;
  let setupTag = 0;
  session.subscribe(() => {
    if (pending && !pending.stillSignedIn()) pending = null;
  });

  const requirePending = (rootFingerprint: string): PendingTwoFactorSetup => {
    if (
      !pending?.stillSignedIn() ||
      pending.rootFingerprint !== rootFingerprint
    ) {
      pending = null;
      throw new TwoFactorRequestError(
        "Start authenticator setup first",
        TWO_FACTOR_ERROR_CODES.setupMissing,
        409,
      );
    }
    return pending;
  };

  return {
    async beginSetup(): Promise<TwoFactorSetup> {
      const root = await requireRootSigningIdentity(identity);
      const stillSignedIn = session.captureSignIn();
      const tag = ++setupTag;
      const setup = await requestSignedSetup(api, session, root, true);
      if (stillSignedIn() && tag === setupTag) {
        pending = {
          challenge: setup.setupChallenge,
          rootFingerprint: root.fingerprint,
          stillSignedIn,
        };
      }
      return { otpauthUri: setup.otpauthUri, secret: setup.secret };
    },
    async enable(code, options = {}) {
      const root = await requireRootSigningIdentity(identity);
      const setup = requirePending(root.fingerprint);
      const stillSignedIn = session.captureSignIn();
      const startedWith = session.snapshot.authToken;
      const rootSignature = bytesToBase64(
        sign(
          twoFactorEnableSigningBytes({
            apiOrigin: api.getAuthOrigin(),
            fingerprint: root.fingerprint,
            setupChallenge: setup.challenge,
          }),
          root.signingKeyPair.signingPrivateKey,
        ),
      );
      const enabled = await store.trackMutation(
        async () => {
          const result = await api.enableTwoFactorResult({
            code,
            rememberDevice: options.rememberDevice ?? false,
            rootSignature,
            setupChallenge: setup.challenge,
          });
          if (
            !result.ok &&
            (result.code === TWO_FACTOR_ERROR_CODES.alreadyEnabled ||
              result.code === TWO_FACTOR_ERROR_CODES.rootKeyRequired ||
              result.code === TWO_FACTOR_ERROR_CODES.setupMissing) &&
            pending === setup
          ) {
            pending = null;
          }
          const data = dataOrThrow(result);
          if (pending === setup) pending = null;
          return data;
        },
        ({ recoveryCodes }) => ({
          enabled: true,
          recoveryCodesRemaining: recoveryCodes.length,
          requiredByOrganizationIds: [],
          sessionVerified: true,
        }),
      );
      if (enabled.deviceToken && stillSignedIn()) {
        session.setContext({ twoFactorDeviceToken: enabled.deviceToken });
      }
      if (session.snapshot.authToken === startedWith) {
        hooks.onSessionVerified();
      }
      return enabled.recoveryCodes;
    },
  };
}

/**
 * The remembered-device token lives with the session the host persists.
 * `onSessionVerified` runs once `enable` makes this session pass a second
 * factor, the edge an organization's refusal of it waited for.
 */
export function createTwoFactor(
  api: TwoFactorApi,
  session: TwoFactorSession,
  deps: {
    readonly identity: TwoFactorIdentity;
    readonly onSessionVerified: () => void;
  },
): TwoFactor {
  const store = createTwoFactorStatusStore(session);
  const enrollment = createPendingSetupActions({
    api,
    hooks: { onSessionVerified: deps.onSessionVerified },
    identity: deps.identity,
    session,
    store,
  });
  let inFlightStatus: {
    readonly generation: number;
    readonly promise: Promise<TwoFactorStatus>;
    readonly token: string | null;
  } | null = null;
  return {
    get snapshot() {
      return store.snapshot;
    },
    subscribe: store.subscribe,
    status(): Promise<TwoFactorStatus> {
      const currentToken = session.snapshot.authToken;
      const currentGeneration = store.generation;
      if (
        inFlightStatus &&
        inFlightStatus.token === currentToken &&
        inFlightStatus.generation === currentGeneration
      ) {
        return inFlightStatus.promise;
      }
      const promise = store
        .trackRead(async () =>
          dataOrThrow(await api.getTwoFactorStatusResult()),
        )
        .finally(() => {
          if (inFlightStatus?.promise === promise) {
            inFlightStatus = null;
          }
        });
      inFlightStatus = {
        generation: currentGeneration,
        promise,
        token: currentToken,
      };
      return promise;
    },
    ...enrollment,
    async disable(answer: TwoFactorAnswer) {
      const stillSignedIn = session.captureSignIn();
      // The server signs this session out too; its renewal starts afresh.
      await store.trackMutation(
        async () =>
          dataOrThrow(await api.disableTwoFactorResult({ ...answer })),
        (status) => status,
      );
      if (stillSignedIn()) {
        session.setContext({ twoFactorDeviceToken: null });
      }
    },
    async regenerateRecoveryCodes(answer: TwoFactorAnswer) {
      const replaced = await store.trackMutation(
        async () =>
          dataOrThrow(
            await api.regenerateTwoFactorRecoveryCodesResult({ ...answer }),
          ),
        ({ recoveryCodes }, previous) => ({
          enabled: true,
          recoveryCodesRemaining: recoveryCodes.length,
          requiredByOrganizationIds: [],
          sessionVerified: previous?.sessionVerified ?? true,
        }),
      );
      return replaced.recoveryCodes;
    },
  };
}
