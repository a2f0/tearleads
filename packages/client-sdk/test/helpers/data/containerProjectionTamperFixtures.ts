import type { AccessEvent } from "@tearleads/crypto";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";

export function tamperFirstProjectionEventSignature(
  projection: ContainerWriterProjectionResponse,
): ContainerWriterProjectionResponse {
  const tamperedProjection = structuredClone(projection);
  const signedEvent = tamperedProjection.path[0]?.event
    .event as unknown as AccessEvent;
  const signature = signedEvent.signature;
  if (typeof signature !== "string" || signature.length === 0) {
    throw new Error("Expected signed container event fixture");
  }

  // Change one trailing character so signature verification fails while the
  // surrounding event shape stays intact. If it already ends in "A", use "B";
  // otherwise use "A" so the tampered value is guaranteed to differ.
  signedEvent.signature = `${signature.slice(0, -1)}${
    signature.endsWith("A") ? "B" : "A"
  }`;
  return tamperedProjection;
}
