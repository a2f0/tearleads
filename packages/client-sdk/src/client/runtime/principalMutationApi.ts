import type { ApiClient } from "@tearleads/api-client";
import { parseArtifactSigner, type SigningKeyPair } from "@tearleads/crypto";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import { recoverJournaledPrincipalMutation } from "../../workflows/organizations";
import {
  abandonJournaledPrincipalMutation,
  discardUnreadableJournaledPrincipalMutation,
  type PrincipalMutationRecoveryApi,
  readJournaledPrincipalMutation,
} from "../../workflows/organizations/principalMutations/principalMutationJournalManagement";
import { createPrincipalMutationDispatcher } from "./principalMutationDeadline";
import {
  createJournaledPrincipalMutations,
  dispatchAuthoredPrincipalMutation,
  type JournaledPrincipalMutationMethods,
} from "./principalMutationDispatch";

function resolveJournalDeviceSigner(
  artifactSigner:
    | { readonly deviceName: string; readonly fingerprint: string }
    | null
    | undefined,
): PrincipalMutationRuntimeScope["deviceSigner"] {
  if (!artifactSigner) return null;
  const parsed = parseArtifactSigner(artifactSigner.deviceName);
  return parsed.kind === "device"
    ? { deviceId: parsed.deviceId, fingerprint: artifactSigner.fingerprint }
    : null;
}

export function buildPrincipalMutationRuntimeScope(input: {
  readonly artifactSigner:
    | {
        readonly deviceName: string;
        readonly fingerprint: string;
        readonly privateKey: Uint8Array;
        readonly publicKey?: Uint8Array | undefined;
      }
    | null
    | undefined;
  readonly database: object;
  readonly databaseReady: boolean;
  readonly execSql: () => ExecSql;
  readonly generation: number;
  readonly identityTrustDomain: string | null | undefined;
  readonly isAuthenticated: boolean;
  readonly signingFingerprint: string | null | undefined;
  readonly signingKeyPair: SigningKeyPair | null | undefined;
  readonly userId: string | null | undefined;
}): PrincipalMutationRuntimeScope | null {
  const deviceSigner = resolveJournalDeviceSigner(input.artifactSigner);
  const usingDeviceKey =
    !input.signingKeyPair &&
    deviceSigner !== null &&
    Boolean(input.artifactSigner?.publicKey);
  const effectiveSigningKeyPair: SigningKeyPair | null =
    input.signingKeyPair ??
    (usingDeviceKey && input.artifactSigner?.publicKey
      ? {
          signingPrivateKey: input.artifactSigner.privateKey,
          signingPublicKey: input.artifactSigner.publicKey,
        }
      : null);
  const effectiveSigningFingerprint = usingDeviceKey
    ? deviceSigner?.fingerprint
    : input.signingFingerprint;
  if (
    !input.isAuthenticated ||
    !input.userId ||
    !effectiveSigningKeyPair ||
    !effectiveSigningFingerprint ||
    !input.identityTrustDomain ||
    !input.databaseReady
  ) {
    return null;
  }
  return {
    database: input.database,
    deviceSigner,
    execSql: input.execSql(),
    generation: input.generation,
    identityTrustDomain: input.identityTrustDomain,
    signingFingerprint: effectiveSigningFingerprint,
    signingKeyPair: effectiveSigningKeyPair,
    userId: input.userId,
  };
}

export interface PrincipalMutationRuntimeScope {
  readonly database: object;
  readonly deviceSigner?:
    | {
        readonly deviceId: string;
        readonly fingerprint: string;
      }
    | null
    | undefined;
  readonly execSql: ExecSql;
  readonly generation: number;
  readonly identityTrustDomain: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly userId: string;
}

function sameDeviceSigner(
  current: PrincipalMutationRuntimeScope["deviceSigner"],
  bound: PrincipalMutationRuntimeScope["deviceSigner"],
): boolean {
  if (!current || !bound) return (current ?? null) === (bound ?? null);
  return (
    current.deviceId === bound.deviceId &&
    current.fingerprint === bound.fingerprint
  );
}

function sameScope(
  current: PrincipalMutationRuntimeScope | null,
  bound: PrincipalMutationRuntimeScope | null,
): boolean {
  if (!current || !bound) return current === bound;
  return (
    current.database === bound.database &&
    sameDeviceSigner(current.deviceSigner, bound.deviceSigner) &&
    current.execSql === bound.execSql &&
    current.generation === bound.generation &&
    current.identityTrustDomain === bound.identityTrustDomain &&
    current.signingFingerprint === bound.signingFingerprint &&
    current.signingKeyPair.signingPrivateKey ===
      bound.signingKeyPair.signingPrivateKey &&
    current.signingKeyPair.signingPublicKey ===
      bound.signingKeyPair.signingPublicKey &&
    current.userId === bound.userId
  );
}

export type PrincipalMutationApi = ApiClient & PrincipalMutationRecoveryApi;
type MutationOverrides = JournaledPrincipalMutationMethods &
  PrincipalMutationRecoveryApi;

interface PrincipalMutationApiCustodyInput {
  readonly api: ApiClient;
  /** Binds a mutation's committed read-model lease to its session. */
  readonly readSessionGeneration?: (() => number) | undefined;
  readonly signIn?: { readonly epoch: number; guard(): () => void };
  readonly readScope: () => PrincipalMutationRuntimeScope | null;
  readonly principalMutationTimeoutMs?: number | undefined;
}

function mutationContext(
  input: PrincipalMutationApiCustodyInput,
  scope: PrincipalMutationRuntimeScope | null,
  organizationId: string,
) {
  if (!scope)
    throw new Error(
      "Principal mutations require an authenticated signing identity, a trusted API origin and durable local storage",
    );
  return {
    domainScope: scope.database,
    sessionGeneration: input.readSessionGeneration?.() ?? 0,
    execSql: scope.execSql,
    signingKeyPair: scope.signingKeyPair,
    scope: {
      deviceSigner: scope.deviceSigner ?? null,
      identityTrustDomain: scope.identityTrustDomain,
      organizationId,
      signingFingerprint: scope.signingFingerprint,
      userId: scope.userId,
    },
    stillCurrent: () => sameScope(input.readScope(), scope),
  };
}

/** Keep API methods bound to their real receiver and journal principal policy and group lifecycle writes. */
export function createPrincipalMutationApiCustody(
  input: PrincipalMutationApiCustodyInput,
) {
  const dispatch = createPrincipalMutationDispatcher(
    input.principalMutationTimeoutMs,
  );
  let cached: {
    epoch: number | undefined;
    scope: PrincipalMutationRuntimeScope | null;
    api: PrincipalMutationApi;
  } | null = null;
  return {
    bind(): PrincipalMutationApi {
      const scope = input.readScope();
      const epoch = input.signIn?.epoch;
      if (cached && epoch === cached.epoch && sameScope(scope, cached.scope))
        return cached.api;
      const context = (organizationId: string) =>
        mutationContext(input, scope, organizationId);
      const read: PrincipalMutationRecoveryApi["readPendingPrincipalMutation"] =
        async (organizationId) =>
          scope
            ? readJournaledPrincipalMutation(context(organizationId))
            : null;
      const abandon: PrincipalMutationRecoveryApi["abandonPendingPrincipalMutation"] =
        async (organizationId, mutation, acknowledgeUnknownOutcome) =>
          abandonJournaledPrincipalMutation({
            ...context(organizationId),
            mutation,
            acknowledgeUnknownOutcome,
          });
      const methods = {
        ...createJournaledPrincipalMutations(input.api, context, dispatch),
        discardUnreadablePrincipalMutation: async (
          organizationId,
          recordId,
          acknowledgeUnknownOutcome,
        ) =>
          discardUnreadableJournaledPrincipalMutation({
            ...context(organizationId),
            recordId,
            acknowledgeUnknownOutcome,
          }),
        readPendingPrincipalMutation: read,
        abandonPendingPrincipalMutation: abandon,
        recoverPendingPrincipalMutation: async (organizationId) => {
          await recoverJournaledPrincipalMutation({
            ...context(organizationId),
            submit: (mutation) =>
              dispatch({ reportErrors: false }, (dispatchOptions) =>
                dispatchAuthoredPrincipalMutation(
                  input.api,
                  organizationId,
                  mutation,
                  dispatchOptions,
                ),
              ),
          });
        },
      } satisfies MutationOverrides;
      const api = bindMutationMethods(
        input.api,
        methods,
        input.signIn?.guard(),
      );
      cached = { epoch, scope, api };
      return api;
    },
  };
}

function bindMutationMethods(
  api: ApiClient,
  methods: MutationOverrides,
  assertCurrent?: () => void,
): PrincipalMutationApi {
  const boundMethods = new Map<
    PropertyKey,
    { source: unknown; bound: unknown }
  >();
  const bound = new Proxy(api, {
    get(target, property) {
      if (Object.hasOwn(methods, property))
        return Reflect.get(methods, property);
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const previous = boundMethods.get(property);
      if (previous?.source === value) return previous.bound;
      const bound = (...args: unknown[]) => {
        assertCurrent?.();
        return Reflect.apply(value, target, args);
      };
      boundMethods.set(property, { source: value, bound });
      return bound;
    },
  });
  // The checked overrides supply the signatures; verify their presence through
  // the reflective boundary before exposing the extended API to callers.
  if (!hasRecoveryMethods(bound))
    throw new Error("Principal mutation recovery methods are unavailable");
  return bound;
}

function hasRecoveryMethods(api: ApiClient): api is PrincipalMutationApi {
  return (
    typeof Reflect.get(api, "readPendingPrincipalMutation") === "function" &&
    typeof Reflect.get(api, "recoverPendingPrincipalMutation") === "function" &&
    typeof Reflect.get(api, "abandonPendingPrincipalMutation") === "function" &&
    typeof Reflect.get(api, "discardUnreadablePrincipalMutation") === "function"
  );
}
