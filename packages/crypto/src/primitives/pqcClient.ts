import { createPqcClient, type PqcServiceClient } from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

export const pqcClient: PqcServiceClient =
  createPqcClient(defaultCoreTransport);
