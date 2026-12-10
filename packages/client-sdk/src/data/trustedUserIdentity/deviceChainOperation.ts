import type {
  TrustedUserIdentityResolver,
  UserDeviceChainResolver,
} from "./types";

/**
 * The resolver for one caller operation. Every device chain read made through
 * it carries the operation's token, so a step that requires a user's chain
 * fresh is answered by a read of the server an earlier step of the same
 * operation made, and a user's head is checked once per operation.
 *
 * Make one per attempt: a retry after a refusal is a new operation, and reads
 * the server again.
 */
export function scopeDeviceChainOperation(
  resolver: TrustedUserIdentityResolver,
): TrustedUserIdentityResolver {
  const { userDeviceChain } = resolver;
  if (!userDeviceChain) return resolver;
  const operation = {};
  const scopedChain: UserDeviceChainResolver = (identity, options) =>
    userDeviceChain(identity, { ...options, operation });
  // The resolver is a function carrying its batch reader and chain readers.
  return Object.assign((userId: string) => resolver(userId), resolver, {
    userDeviceChain: scopedChain,
  });
}
