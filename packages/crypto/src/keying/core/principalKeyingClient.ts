import {
  createPrincipalKeyingServiceClient,
  type PrincipalKeyingServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

/**
 * Verification of principal states, principal policies and their history,
 * and organization authorizations, by `@tearleads/core`. Every call is synchronous and
 * crosses into the core once. An artifact crosses as `encodeArtifactJson`
 * writes it, and an answer is read with coreKeying.ts.
 */
export const principalKeyingClient: PrincipalKeyingServiceClient =
  createPrincipalKeyingServiceClient(defaultCoreTransport);
