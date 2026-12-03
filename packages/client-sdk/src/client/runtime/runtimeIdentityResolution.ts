import type { UserDeviceChainProgress } from "@tearleads/crypto";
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
  type StagedUserIdentityOptions,
  type StagedUserIdentityResolver,
  type TrustedUserIdentityResolver,
  type UserDeviceChainResolver,
} from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import type { Session } from "../session/sessionTypes";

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
    resolveDeviceSigner: deviceSigner,
    resolveUserDeviceChain: rawUserDeviceChain,
  } = createUserDeviceChainResolver(
    createApiUserDeviceChainSource(dependencies.api),
  );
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
  return { trustedUserIdentityService, resolveTrustedUserIdentity };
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
