import {
  createUserDeviceStateServiceClient,
  type UserDeviceStateServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

/**
 * Verification of a user's signed device chain, its key epochs and keyrings,
 * and device pairing, by `@tearleads/core`. Every call is synchronous and
 * crosses into the core once. An artifact crosses as `encodeArtifactJson`
 * writes it, and an answer is read with coreKeying.ts.
 */
export const userDeviceStateClient: UserDeviceStateServiceClient =
  createUserDeviceStateServiceClient(defaultCoreTransport);
