import { UnverifiedUserIdentityError } from "../../data/trustedUserIdentity/admission";

export { UnverifiedUserIdentityError };

export interface ResolvedUserIdentity {
  encapsulationKeyFingerprint: string;
  encapsulationPublicKey: string;
  signingKeyFingerprint: string;
  signingPublicKey: string;
  userId: string;
}

/**
 * Identity links are the only way to admit another user. There is no lookup
 * by user ID that trusts the server's first answer.
 */
export interface UserIdentities {
  createLink(appUrl: string): Promise<string>;
  createLinkFor(userId: string, appUrl: string): Promise<string | null>;
  verifyLink(link: string): Promise<ResolvedUserIdentity>;
  resolveVerified(userId: string): Promise<ResolvedUserIdentity | null>;
}
