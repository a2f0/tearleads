import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";

export function decodeCanonicalBase64(input: {
  readonly value: string;
  readonly label: string;
  readonly expectedBytes?: number | undefined;
  readonly onError: (message: string, cause?: unknown) => never;
}): Uint8Array {
  if (
    input.expectedBytes !== undefined &&
    input.value.length !== 4 * Math.ceil(input.expectedBytes / 3)
  ) {
    input.onError(`${input.label} has an invalid encoded length`);
  }
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(input.value);
  } catch (error) {
    input.onError(`${input.label} must use canonical base64`, error);
  }
  if (
    (input.expectedBytes !== undefined &&
      bytes.byteLength !== input.expectedBytes) ||
    bytesToBase64(bytes) !== input.value
  ) {
    input.onError(
      input.expectedBytes !== undefined
        ? `${input.label} must encode exactly ${input.expectedBytes} bytes in canonical base64`
        : `${input.label} must use canonical base64`,
    );
  }
  return bytes;
}
