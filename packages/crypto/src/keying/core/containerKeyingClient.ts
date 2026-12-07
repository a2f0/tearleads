import {
  type ContainerKeyingServiceClient,
  createContainerKeyingServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

/**
 * Verification of access events and manifests, container access manifests,
 * and container key-encryption-key state, by `@tearleads/core`. Every call is synchronous and
 * crosses into the core once. An artifact crosses as `encodeArtifactJson`
 * writes it, and an answer is read with coreKeying.ts.
 */
export const containerKeyingClient: ContainerKeyingServiceClient =
  createContainerKeyingServiceClient(defaultCoreTransport);
