const trustedUserIdentityBrand: unique symbol = Symbol("trustedUserIdentity");
const trustedUserIdentityBrandValue = true;
const trustedUserIdentities = new WeakSet<object>();

/**
 * A complete user identity bundle that has passed strict key validation and
 * the durable pin comparison for its trust domain.
 *
 * The nominal brand keeps raw API and organization response objects from being
 * accepted at cryptographic boundaries by structural typing. Its private
 * symbol is non-enumerable, runtime checks verify membership in a private
 * `WeakSet`, the object is frozen, and public-key getters return defensive
 * copies so cloning or key-byte mutation cannot forge or corrupt a trusted
 * identity.
 */
export interface TrustedUserIdentity {
  readonly [trustedUserIdentityBrand]: true;
  readonly encapsulationKeyFingerprint: string;
  /** Returns a defensive copy of the validated public key bytes on each read. */
  readonly encapsulationPublicKey: Uint8Array;
  readonly identityTrustDomain: string;
  readonly signingKeyFingerprint: string;
  /** Returns a defensive copy of the validated public key bytes on each read. */
  readonly signingPublicKey: Uint8Array;
  readonly userId: string;
}

/** Strictly decoded and self-consistent, but not yet accepted by durable TOFU. */
export interface ValidatedUserIdentityCandidate {
  readonly encapsulationKeyFingerprint: string;
  readonly encapsulationPublicKey: Uint8Array;
  readonly identityTrustDomain: string;
  readonly signingKeyFingerprint: string;
  readonly signingPublicKey: Uint8Array;
  readonly userId: string;
}

export interface RemoteUserIdentityCandidate {
  readonly encapsulationKeyFingerprint: string;
  readonly encapsulationPublicKey: string;
  readonly signingKeyFingerprint: string;
  readonly signingPublicKey: string;
  readonly userId: string;
}

export interface LocalUserIdentityCandidate {
  readonly encapsulationPublicKey: Uint8Array;
  readonly signingKeyFingerprint?: string | null | undefined;
  readonly signingPublicKey: Uint8Array;
}

function copyPublicKeyBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function brandTrustedUserIdentity(
  input: ValidatedUserIdentityCandidate,
): TrustedUserIdentity {
  const encapsulationPublicKey = copyPublicKeyBytes(
    input.encapsulationPublicKey,
  );
  const signingPublicKey = copyPublicKeyBytes(input.signingPublicKey);
  const trusted: TrustedUserIdentity = {
    [trustedUserIdentityBrand]: trustedUserIdentityBrandValue,
    encapsulationKeyFingerprint: input.encapsulationKeyFingerprint,
    identityTrustDomain: input.identityTrustDomain,
    signingKeyFingerprint: input.signingKeyFingerprint,
    userId: input.userId,
    get encapsulationPublicKey(): Uint8Array {
      return encapsulationPublicKey.slice();
    },
    get signingPublicKey(): Uint8Array {
      return signingPublicKey.slice();
    },
  };
  Object.defineProperty(trusted, trustedUserIdentityBrand, {
    configurable: false,
    enumerable: false,
    value: trustedUserIdentityBrandValue,
    writable: false,
  });
  Object.freeze(trusted);
  trustedUserIdentities.add(trusted);
  return trusted;
}

export function isTrustedUserIdentity(
  value: unknown,
): value is TrustedUserIdentity {
  return (
    typeof value === "object" &&
    value !== null &&
    trustedUserIdentities.has(value)
  );
}
