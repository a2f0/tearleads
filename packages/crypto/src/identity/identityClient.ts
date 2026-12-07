import {
  createIdentityClient,
  type IdentityServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

export const identityClient: IdentityServiceClient =
  createIdentityClient(defaultCoreTransport);
