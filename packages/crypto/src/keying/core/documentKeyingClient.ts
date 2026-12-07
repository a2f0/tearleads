import {
  createDocumentKeyingServiceClient,
  type DocumentKeyingServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

/**
 * Verification of write headers, document content-key bundles, and document
 * link sets, by `@tearleads/core`. Every call is synchronous and
 * crosses into the core once. An artifact crosses as `encodeArtifactJson`
 * writes it, and an answer is read with coreKeying.ts.
 */
export const documentKeyingClient: DocumentKeyingServiceClient =
  createDocumentKeyingServiceClient(defaultCoreTransport);
