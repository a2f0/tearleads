import type { PrincipalProjectionMemberRequest } from "@tearleads/validators/request";
import {
  requireTrustedUserIdentityResolver,
  resolveCurrentUserEncryptionTarget,
  type TrustedUserIdentity,
  type TrustedUserIdentityResolver,
  type UserEncryptionKeyTarget,
} from "../../data/trustedUserIdentity";

export function projectionUserIds(
  projection: ReadonlyArray<PrincipalProjectionMemberRequest>,
): string[] {
  return projection.map((member) => member.userId);
}

export async function resolveRequiredUserIdentities(input: {
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly userIds: readonly string[];
}): Promise<TrustedUserIdentity[]> {
  const resolveTrustedUserIdentity = requireTrustedUserIdentityResolver(
    input.resolveTrustedUserIdentity,
  );
  const userIds = [...new Set(input.userIds)];
  const identities = await Promise.all(
    userIds.map((userId) => resolveTrustedUserIdentity(userId)),
  );
  return identities.map((identity, index) => {
    if (!identity) {
      throw new Error(
        `User identity could not be loaded for ${userIds[index]}`,
      );
    }
    return identity;
  });
}

export async function resolveRequiredUserEncryptionTargets(input: {
  readonly identities: readonly TrustedUserIdentity[];
  readonly refresh?: boolean | undefined;
  readonly refreshUserIds?: ReadonlySet<string> | undefined;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
}): Promise<UserEncryptionKeyTarget[]> {
  return Promise.all(
    input.identities.map((identity) =>
      resolveCurrentUserEncryptionTarget({
        identity,
        refresh:
          input.refresh === true ||
          input.refreshUserIds?.has(identity.userId) === true,
        userDeviceChain: input.resolveTrustedUserIdentity.userDeviceChain,
      }),
    ),
  );
}

export function createUserEncryptionTargetsRefresher(
  identities: readonly TrustedUserIdentity[],
  resolveTrustedUserIdentity: TrustedUserIdentityResolver,
): () => Promise<UserEncryptionKeyTarget[]> {
  return () =>
    resolveRequiredUserEncryptionTargets({
      identities,
      refresh: true,
      resolveTrustedUserIdentity,
    });
}
