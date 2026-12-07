import {
  type CanonicalServiceClient,
  createCanonicalServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

/**
 * Canonical JSON, keying domain hashes, and signer names, computed by
 * `@tearleads/core`. Every call is synchronous and crosses into the core once.
 */
export const canonicalClient: CanonicalServiceClient =
  createCanonicalServiceClient(defaultCoreTransport);
