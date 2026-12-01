import type { ApiClient, RequestResult } from "@tearleads/api-client";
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

type TwoFactorApi = Pick<
  ApiClient,
  | "beginTwoFactorSetupResult"
  | "disableTwoFactorResult"
  | "enableTwoFactorResult"
  | "getTwoFactorStatusResult"
  | "regenerateTwoFactorRecoveryCodesResult"
>;

type TwoFactorSession = Pick<
  Session,
  "captureSignIn" | "setContext" | "snapshot" | "subscribe"
>;

function dataOrThrow<T>(result: RequestResult<T>): T {
  if (result.ok) return result.data;
  throw new TwoFactorRequestError(
    result.message,
    result.code ?? null,
    result.status,
  );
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

/**
 * The remembered-device token lives with the session the host persists.
 * `onSessionVerified` runs once `enable` makes this session pass a second
 * factor, the edge an organization's refusal of it waited for.
 */
export function createTwoFactor(
  api: TwoFactorApi,
  session: TwoFactorSession,
  hooks: { readonly onSessionVerified: () => void },
): TwoFactor {
  const store = createTwoFactorStatusStore(session);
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
    async beginSetup(): Promise<TwoFactorSetup> {
      return dataOrThrow(await api.beginTwoFactorSetupResult());
    },
    async enable(code, options = {}) {
      const stillSignedIn = session.captureSignIn();
      const startedWith = session.snapshot.authToken;
      const enabled = await store.trackMutation(
        async () =>
          dataOrThrow(
            await api.enableTwoFactorResult({
              code,
              rememberDevice: options.rememberDevice ?? false,
            }),
          ),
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
