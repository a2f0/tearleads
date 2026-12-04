import {
  parseArtifactSigner,
  type UserDeviceChainProgress,
} from "@tearleads/crypto";
import type { PrincipalHistoryProtectionLease } from "../../data/principals/principalHistoryProtection";
import {
  runWithSecurityIncidentReporting,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import {
  createApiUserDeviceChainSource,
  createApiUserIdentitySource,
  createTrustedUserIdentityService,
  createUserDeviceChainResolver,
  type DeviceSignerResolver,
  loadPinnedUserIdentity,
  type StagedUserIdentityOptions,
  type StagedUserIdentityResolver,
  type TrustedUserIdentityResolver,
  type UserDeviceChainResolver,
} from "../../data/trustedUserIdentity";
import {
  createProvisionedStatePrimer,
  type ProvisionedStatePrimer,
} from "../../workflows/registration/provisionedStatePrimer";
import type { Identity } from "../identity";
import type { Session } from "../session/sessionTypes";
import type { Database } from "./database";

/** Compose both direct resolution and scoped structural pin reads with reporting. */
export function createRuntimeIdentityResolution(
  dependencies: {
    readonly api: Parameters<typeof createApiUserIdentitySource>[0] &
      Parameters<typeof createApiUserDeviceChainSource>[0];
    readonly identity: Pick<
      Identity,
      "encapsulationKeyPair" | "signingKeyPair" | "signingFingerprint"
    >;
    readonly identityTrustDomain: string | null;
    readonly onOwnUserDeviceChainProgress?:
      | ((progress: UserDeviceChainProgress) => Promise<void>)
      | undefined;
    readonly readArtifactSigner?:
      | (() => {
          readonly deviceName: string;
          readonly fingerprint: string;
          readonly publicKey?: Uint8Array | undefined;
        } | null)
      | undefined;
    readonly reportSecurityIncident: SecurityIncidentReporter;
    readonly session: Pick<Session, "userId" | "organizationId">;
  },
  getExecSql: () => ExecSql | null,
  getScopeGeneration: () => unknown,
) {
  const trustedUserIdentityService = createTrustedUserIdentityService({
    getExecSql,
    getScopeGeneration,
    getLocalIdentity: () => {
      const { encapsulationKeyPair, signingKeyPair, signingFingerprint } =
        dependencies.identity;
      return encapsulationKeyPair && signingKeyPair
        ? {
            encapsulationPublicKey: encapsulationKeyPair.publicKey,
            signingPublicKey: signingKeyPair.signingPublicKey,
            signingKeyFingerprint: signingFingerprint,
          }
        : null;
    },
    getLocalUserId: () => dependencies.session.userId,
    identityTrustDomain: dependencies.identityTrustDomain,
    remoteSource: createApiUserIdentitySource(dependencies.api),
  });
  const report = <T>(userId: string, operation: () => Promise<T>) =>
    runWithSecurityIncidentReporting(
      dependencies.reportSecurityIncident,
      {
        objectId: userId,
        objectKind: "user",
        operation: "user.identity.resolve",
        organizationId: dependencies.session.organizationId,
      },
      operation,
    );
  // A refusal here is the refusal of the artifact being verified, so the
  // workflow verifying it reports it, as it does any other verification
  // failure of that artifact.
  const {
    resolveDeviceSigner: rawDeviceSigner,
    resolveUserDeviceChain: rawUserDeviceChain,
    seedChain,
  } = createUserDeviceChainResolver(
    createApiUserDeviceChainSource(dependencies.api),
  );
  const deviceSigner = dependencies.readArtifactSigner
    ? withLocalDeviceSignerShortCircuit({
        fallback: rawDeviceSigner,
        readArtifactSigner: dependencies.readArtifactSigner,
        readRootFingerprint: () => dependencies.identity.signingFingerprint,
        readUserId: () => dependencies.session.userId,
      })
    : rawDeviceSigner;
  const userDeviceChain: UserDeviceChainResolver = async (
    identity,
    options,
  ) => {
    const progress = await rawUserDeviceChain(identity, options);
    if (progress && progress.userId === dependencies.session.userId) {
      await dependencies.onOwnUserDeviceChainProgress?.(progress);
    }
    return progress;
  };
  const resolveTrustedUserIdentity: TrustedUserIdentityResolver = Object.assign(
    (userId: string) =>
      report(userId, () => trustedUserIdentityService.resolve(userId)),
    {
      withPinnedIdentities: <T>(
        userIds: readonly string[],
        verify: (resolve: StagedUserIdentityResolver) => Promise<T>,
        options: StagedUserIdentityOptions,
      ) => {
        const withPinnedIdentities =
          trustedUserIdentityService.resolve.withPinnedIdentities;
        if (!withPinnedIdentities)
          throw new Error("Trusted identity batch reader is unavailable");
        return withPinnedIdentities(
          userIds,
          (resolve) =>
            verify((userId) => report(userId, () => resolve(userId))),
          options,
        );
      },
      deviceSigner,
      userDeviceChain,
    },
  );
  const seedUserDeviceChain = createSeedUserDeviceChain(
    dependencies.identityTrustDomain,
    seedChain,
  );
  return {
    trustedUserIdentityService,
    resolveTrustedUserIdentity,
    seedUserDeviceChain,
  };
}

/** Priming reads the runtime's database, identity and trust pins; it pins nothing. */
export function createRuntimeProvisioningPrimer(input: {
  readonly bindLease: () => PrincipalHistoryProtectionLease | undefined;
  readonly database: Pick<Database, "client">;
  readonly deviceSigner: TrustedUserIdentityResolver["deviceSigner"];
  readonly deviceSigningFingerprint: () => string | null;
  readonly identity: Pick<Identity, "signingFingerprint">;
  readonly identityTrustDomain: string | null;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly readyExecSql: () => ExecSql | null;
}): ProvisionedStatePrimer {
  return createProvisionedStatePrimer({
    bindLease: input.bindLease,
    deviceSigner: input.deviceSigner,
    deviceSigningFingerprint: input.deviceSigningFingerprint,
    execSqlFor: (database) =>
      input.database.client === database ? input.readyExecSql() : null,
    loadPinnedIdentity: async (execSql, userId) =>
      input.identityTrustDomain
        ? loadPinnedUserIdentity({
            execSql,
            identityTrustDomain: input.identityTrustDomain,
            userId,
          })
        : null,
    logError: input.logError,
    signingFingerprint: () => input.identity.signingFingerprint,
  });
}

function createSeedUserDeviceChain(
  identityTrustDomain: string | null,
  seedChain: ReturnType<typeof createUserDeviceChainResolver>["seedChain"],
) {
  return (input: {
    readonly encapsulationKeyFingerprint: string;
    readonly encapsulationPublicKey: Uint8Array;
    readonly progress: UserDeviceChainProgress;
    readonly signingFingerprint: string;
    readonly signingPublicKey: Uint8Array;
    readonly userId: string;
  }): void => {
    if (!identityTrustDomain) return;
    seedChain(
      {
        encapsulationKeyFingerprint: input.encapsulationKeyFingerprint,
        encapsulationPublicKey: input.encapsulationPublicKey,
        identityTrustDomain,
        signingKeyFingerprint: input.signingFingerprint,
        signingPublicKey: input.signingPublicKey,
        userId: input.userId,
      },
      input.progress,
    );
  };
}

/** A delayed workflow cannot start resolving or pinning an identity in the
 * session that replaced it. The service fences an ongoing pin at commit. */
export function bindSessionIdentityResolver(
  resolve: TrustedUserIdentityResolver,
  signIn: { readonly epoch: number; guard(): () => void },
): () => TrustedUserIdentityResolver {
  let cached:
    | { epoch: number; resolve: TrustedUserIdentityResolver }
    | undefined;
  return () => {
    if (cached?.epoch === signIn.epoch) return cached.resolve;
    const guard = signIn.guard();
    const bound = Object.assign(
      async (userId: string) => {
        guard();
        return resolve(userId);
      },
      {
        withPinnedIdentities: async <T>(
          userIds: readonly string[],
          verify: (resolve: StagedUserIdentityResolver) => Promise<T>,
          options: StagedUserIdentityOptions,
        ) => {
          guard();
          if (!resolve.withPinnedIdentities)
            throw new Error("Trusted identity batch reader is unavailable");
          return resolve.withPinnedIdentities(userIds, verify, options);
        },
      },
    );
    const { deviceSigner, userDeviceChain } = resolve;
    if (deviceSigner) {
      const guarded: DeviceSignerResolver = async (identity, citation) => {
        guard();
        const key = await deviceSigner(identity, citation);
        // The sign-in may have ended while the chain was read.
        guard();
        return key;
      };
      Object.assign(bound, { deviceSigner: guarded });
    }
    if (userDeviceChain) {
      const guarded: UserDeviceChainResolver = async (identity, options) => {
        guard();
        const progress = await userDeviceChain(identity, options);
        guard();
        return progress;
      };
      Object.assign(bound, { userDeviceChain: guarded });
    }
    cached = { epoch: signIn.epoch, resolve: bound };
    return bound;
  };
}

/**
 * Resolves this install's own already-verified enrolled device signing key
 * locally when a citation names its current verified device state, avoiding a
 * redundant `GET /auth/device-states/:userId` round trip during local priming.
 */
function withLocalDeviceSignerShortCircuit(input: {
  readonly fallback: DeviceSignerResolver;
  readonly readArtifactSigner: () => {
    readonly deviceName: string;
    readonly fingerprint: string;
    readonly publicKey?: Uint8Array | undefined;
  } | null;
  readonly readRootFingerprint: () => string | null;
  readonly readUserId: () => string | null;
}): DeviceSignerResolver {
  return async (identity, citation) => {
    const local = input.readArtifactSigner();
    if (
      local?.publicKey &&
      input.readUserId() === identity.userId &&
      input.readRootFingerprint() === identity.signingKeyFingerprint &&
      local.fingerprint === citation.signingKeyFingerprint
    ) {
      const parsed = parseArtifactSigner(local.deviceName);
      if (
        parsed.kind === "device" &&
        parsed.deviceId === citation.deviceId &&
        parsed.stateHash === citation.stateHash
      ) {
        return local.publicKey;
      }
    }
    return input.fallback(identity, citation);
  };
}
