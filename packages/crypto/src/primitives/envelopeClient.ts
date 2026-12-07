import {
  createEnvelopeClient,
  type EnvelopeServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

export const envelopeClient: EnvelopeServiceClient =
  createEnvelopeClient(defaultCoreTransport);
