import { createDocumentSignerDeviceId } from "../../data/documents/documentConstants";
import type { DocumentCreateAuthor } from "../../data/documents/shared/types";

interface DocumentAuthorRuntime {
  auth: {
    organizationId?: string | null;
    userId?: string | null;
  };
  crypto: {
    artifactSigner?:
      | {
          deviceName: string;
          fingerprint: string;
          privateKey: Uint8Array;
        }
      | null
      | undefined;
    signingFingerprint?: string | null;
    signingKeyPair?:
      | {
          signingPrivateKey?: Uint8Array | undefined;
        }
      | null
      | undefined;
  };
}

export function resolveDocumentCreateAuthor(
  runtime: DocumentAuthorRuntime,
): DocumentCreateAuthor | null {
  if (
    !runtime.auth.organizationId ||
    !runtime.crypto.signingFingerprint ||
    !runtime.auth.userId
  ) {
    return null;
  }

  // An enrolled install signs with its device key, under a name that cites
  // the device chain state it is active in (#3503).
  const { artifactSigner } = runtime.crypto;
  if (artifactSigner) {
    return {
      organizationId: runtime.auth.organizationId,
      signerDeviceId: artifactSigner.deviceName,
      signerKeyFingerprint: artifactSigner.fingerprint,
      signerPrivateKey: artifactSigner.privateKey,
      signerUserId: runtime.auth.userId,
    };
  }

  if (!runtime.crypto.signingKeyPair?.signingPrivateKey) {
    return null;
  }

  return {
    organizationId: runtime.auth.organizationId,
    signerDeviceId: createDocumentSignerDeviceId(
      runtime.crypto.signingFingerprint,
    ),
    signerKeyFingerprint: runtime.crypto.signingFingerprint,
    signerPrivateKey: runtime.crypto.signingKeyPair.signingPrivateKey,
    signerUserId: runtime.auth.userId,
  };
}
