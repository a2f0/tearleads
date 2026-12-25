import {
  type EncapsulationKeyPair,
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SECRET_KEY_BYTES,
  ML_KEM1024_PUBLIC_KEY_BYTES,
  ML_KEM1024_SECRET_KEY_BYTES,
  type SigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { isPlainObject } from "@tearleads/validators/isPlainObject";

export const IDENTITY_KEY_PACKAGE_FORMAT = "tearleads.identity-key-package";

export interface RootPublicIdentity {
  readonly encapsulationPublicKey: Uint8Array;
  readonly signingFingerprint: string;
  readonly signingPublicKey: Uint8Array;
}

export function deriveRootIdentity(options: {
  encapsulationKeyPair: EncapsulationKeyPair | null;
  rootIdentity?: RootPublicIdentity | null | undefined;
  signingFingerprint: string | null;
  signingKeyPair: SigningKeyPair | null;
}): RootPublicIdentity | null {
  if (
    options.signingKeyPair &&
    options.encapsulationKeyPair &&
    options.signingFingerprint
  ) {
    return {
      encapsulationPublicKey: options.encapsulationKeyPair.publicKey,
      signingFingerprint: options.signingFingerprint,
      signingPublicKey: options.signingKeyPair.signingPublicKey,
    };
  }
  return options.rootIdentity ?? null;
}

export interface RootIdentityKeyPackage {
  readonly createdAt: string;
  readonly encapsulationKeyPair: {
    readonly publicKey: string;
    readonly secretKey: string;
  };
  readonly format: typeof IDENTITY_KEY_PACKAGE_FORMAT;
  readonly seedPhrase?: string | undefined;
  readonly signingFingerprint: string;
  readonly signingKeyPair: {
    readonly signingPrivateKey: string;
    readonly signingPublicKey: string;
  };
  readonly version: 1;
}

export interface DeviceBackedIdentityKeyPackage {
  readonly createdAt: string;
  readonly format: typeof IDENTITY_KEY_PACKAGE_FORMAT;
  readonly rootRecoveryPublicKey: string;
  readonly rootSigningPublicKey: string;
  readonly signingFingerprint: string;
  readonly version: 2;
}

export type IdentityKeyPackage =
  RootIdentityKeyPackage | DeviceBackedIdentityKeyPackage;

interface ParsedIdentityKeyPackage {
  readonly encapsulationKeyPair: EncapsulationKeyPair | null;
  readonly package: IdentityKeyPackage;
  readonly rootIdentity: RootPublicIdentity;
  readonly signingKeyPair: SigningKeyPair | null;
}

function readStringProperty(
  value: object,
  property: string,
  label: string,
): string {
  const rawValue = Reflect.get(value, property);
  if (typeof rawValue !== "string" || rawValue.length === 0) {
    throw new Error(`Invalid identity key package: ${label} is required.`);
  }

  return rawValue;
}

function readOptionalStringProperty(
  value: object,
  property: string,
  label: string,
): string | null {
  const rawValue = Reflect.get(value, property);
  if (rawValue === undefined || rawValue === null) {
    return null;
  }
  if (typeof rawValue !== "string" || rawValue.length === 0) {
    throw new Error(`Invalid identity key package: ${label} must be a string.`);
  }

  return rawValue;
}

function readBase64Bytes(input: {
  expectedLength: number;
  label: string;
  value: string;
}): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(input.value);
  } catch (error) {
    throw new Error(
      `Invalid identity key package: ${input.label} must be base64.`,
      { cause: error },
    );
  }

  if (bytes.length !== input.expectedLength) {
    throw new Error(
      `Invalid identity key package: ${input.label} has ${bytes.length} bytes, expected ${input.expectedLength}.`,
    );
  }

  return bytes;
}

function readSigningKeyPair(value: unknown): SigningKeyPair {
  if (!isPlainObject(value)) {
    throw new Error(
      "Invalid identity key package: signingKeyPair is required.",
    );
  }

  return {
    signingPrivateKey: readBase64Bytes({
      expectedLength: ML_DSA87_SECRET_KEY_BYTES,
      label: "signing private key",
      value: readStringProperty(
        value,
        "signingPrivateKey",
        "signing private key",
      ),
    }),
    signingPublicKey: readBase64Bytes({
      expectedLength: ML_DSA87_PUBLIC_KEY_BYTES,
      label: "signing public key",
      value: readStringProperty(
        value,
        "signingPublicKey",
        "signing public key",
      ),
    }),
  };
}

function readEncapsulationKeyPair(value: unknown): EncapsulationKeyPair {
  if (!isPlainObject(value)) {
    throw new Error(
      "Invalid identity key package: encapsulationKeyPair is required.",
    );
  }

  return {
    publicKey: readBase64Bytes({
      expectedLength: ML_KEM1024_PUBLIC_KEY_BYTES,
      label: "encapsulation public key",
      value: readStringProperty(value, "publicKey", "encapsulation public key"),
    }),
    secretKey: readBase64Bytes({
      expectedLength: ML_KEM1024_SECRET_KEY_BYTES,
      label: "encapsulation secret key",
      value: readStringProperty(value, "secretKey", "encapsulation secret key"),
    }),
  };
}

/**
 * Writes an identity as a package. The keys must belong together, and to the
 * phrase: nothing is derived again here.
 */
export async function createIdentityKeyPackage(input: {
  encapsulationKeyPair: EncapsulationKeyPair | null;
  rootIdentity?: RootPublicIdentity | null | undefined;
  seedPhrase?: string | null | undefined;
  signingFingerprint: string | null;
  signingKeyPair: SigningKeyPair | null;
}): Promise<IdentityKeyPackage> {
  if (input.signingKeyPair && input.encapsulationKeyPair) {
    const signingFingerprint =
      input.signingFingerprint ??
      (await toFingerprint(input.signingKeyPair.signingPublicKey));

    return {
      createdAt: new Date().toISOString(),
      encapsulationKeyPair: {
        publicKey: bytesToBase64(input.encapsulationKeyPair.publicKey),
        secretKey: bytesToBase64(input.encapsulationKeyPair.secretKey),
      },
      format: IDENTITY_KEY_PACKAGE_FORMAT,
      ...(input.seedPhrase ? { seedPhrase: input.seedPhrase } : {}),
      signingFingerprint,
      signingKeyPair: {
        signingPrivateKey: bytesToBase64(
          input.signingKeyPair.signingPrivateKey,
        ),
        signingPublicKey: bytesToBase64(input.signingKeyPair.signingPublicKey),
      },
      version: 1,
    };
  }

  if (input.rootIdentity) {
    const signingFingerprint =
      input.signingFingerprint ??
      input.rootIdentity.signingFingerprint ??
      (await toFingerprint(input.rootIdentity.signingPublicKey));
    return {
      createdAt: new Date().toISOString(),
      format: IDENTITY_KEY_PACKAGE_FORMAT,
      rootRecoveryPublicKey: bytesToBase64(
        input.rootIdentity.encapsulationPublicKey,
      ),
      rootSigningPublicKey: bytesToBase64(input.rootIdentity.signingPublicKey),
      signingFingerprint,
      version: 2,
    };
  }

  throw new Error("Cannot export an identity key package without key pairs.");
}

async function parseDeviceBackedIdentityKeyPackage(
  value: object,
  format: typeof IDENTITY_KEY_PACKAGE_FORMAT,
): Promise<ParsedIdentityKeyPackage> {
  const signingFingerprint = readStringProperty(
    value,
    "signingFingerprint",
    "signing fingerprint",
  );
  const rootSigningPublicKey = readBase64Bytes({
    expectedLength: ML_DSA87_PUBLIC_KEY_BYTES,
    label: "root signing public key",
    value: readStringProperty(
      value,
      "rootSigningPublicKey",
      "root signing public key",
    ),
  });
  const computedSigningFingerprint = await toFingerprint(rootSigningPublicKey);
  if (computedSigningFingerprint !== signingFingerprint) {
    throw new Error(
      "Invalid identity key package: signing fingerprint does not match the public key.",
    );
  }
  const rootRecoveryPublicKey = readBase64Bytes({
    expectedLength: ML_KEM1024_PUBLIC_KEY_BYTES,
    label: "root recovery public key",
    value: readStringProperty(
      value,
      "rootRecoveryPublicKey",
      "root recovery public key",
    ),
  });
  return {
    encapsulationKeyPair: null,
    package: {
      createdAt: readStringProperty(value, "createdAt", "created at"),
      format,
      rootRecoveryPublicKey: bytesToBase64(rootRecoveryPublicKey),
      rootSigningPublicKey: bytesToBase64(rootSigningPublicKey),
      signingFingerprint,
      version: 2,
    },
    rootIdentity: {
      encapsulationPublicKey: rootRecoveryPublicKey,
      signingFingerprint,
      signingPublicKey: rootSigningPublicKey,
    },
    signingKeyPair: null,
  };
}

/**
 * Reads a package and checks its fingerprint. It does not check that the keys
 * belong together: `EngineIdentityKeys.checkPackage` does, and a package from
 * outside this device must pass that first.
 */
export async function parseIdentityKeyPackage(
  value: unknown,
): Promise<ParsedIdentityKeyPackage> {
  if (!isPlainObject(value)) {
    throw new Error("Invalid identity key package: expected an object.");
  }

  const format = readStringProperty(value, "format", "format");
  if (format !== IDENTITY_KEY_PACKAGE_FORMAT) {
    throw new Error("Invalid identity key package: unsupported format.");
  }

  const version = Reflect.get(value, "version");
  if (version === 2) {
    return parseDeviceBackedIdentityKeyPackage(value, format);
  }
  if (version !== 1) {
    throw new Error("Invalid identity key package: unsupported version.");
  }

  const signingFingerprint = readStringProperty(
    value,
    "signingFingerprint",
    "signing fingerprint",
  );
  const signingKeyPair = readSigningKeyPair(
    Reflect.get(value, "signingKeyPair"),
  );
  const computedSigningFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  if (computedSigningFingerprint !== signingFingerprint) {
    throw new Error(
      "Invalid identity key package: signing fingerprint does not match the public key.",
    );
  }

  const encapsulationKeyPair = readEncapsulationKeyPair(
    Reflect.get(value, "encapsulationKeyPair"),
  );
  const seedPhrase = readOptionalStringProperty(
    value,
    "seedPhrase",
    "seed phrase",
  );

  return {
    encapsulationKeyPair,
    package: {
      createdAt: readStringProperty(value, "createdAt", "created at"),
      encapsulationKeyPair: {
        publicKey: bytesToBase64(encapsulationKeyPair.publicKey),
        secretKey: bytesToBase64(encapsulationKeyPair.secretKey),
      },
      format,
      ...(seedPhrase ? { seedPhrase } : {}),
      signingFingerprint,
      signingKeyPair: {
        signingPrivateKey: bytesToBase64(signingKeyPair.signingPrivateKey),
        signingPublicKey: bytesToBase64(signingKeyPair.signingPublicKey),
      },
      version,
    },
    rootIdentity: {
      encapsulationPublicKey: encapsulationKeyPair.publicKey,
      signingFingerprint,
      signingPublicKey: signingKeyPair.signingPublicKey,
    },
    signingKeyPair,
  };
}
