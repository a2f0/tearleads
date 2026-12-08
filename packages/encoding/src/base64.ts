const BTOA_CHUNK_BYTES = 8192;

interface NativeBase64Uint8Array extends Uint8Array {
  toBase64(): string;
}

interface NativeBase64Uint8ArrayConstructor extends Uint8ArrayConstructor {
  fromBase64(value: string): Uint8Array<ArrayBuffer>;
}

function hasNativeToBase64(bytes: Uint8Array): bytes is NativeBase64Uint8Array {
  return (
    "toBase64" in bytes && typeof Reflect.get(bytes, "toBase64") === "function"
  );
}

function hasNativeFromBase64(
  ctor: Uint8ArrayConstructor,
): ctor is NativeBase64Uint8ArrayConstructor {
  return (
    "fromBase64" in ctor &&
    typeof Reflect.get(ctor, "fromBase64") === "function"
  );
}

function bytesToBase64Fallback(bytes: Uint8Array): string {
  if (bytes.length <= BTOA_CHUNK_BYTES) {
    return btoa(String.fromCharCode(...bytes));
  }

  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BTOA_CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, offset + BTOA_CHUNK_BYTES);
    chunks.push(String.fromCharCode(...chunk));
  }

  return btoa(chunks.join(""));
}

function base64ToBytesFallback(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (hasNativeToBase64(bytes)) {
    return bytes.toBase64();
  }

  return bytesToBase64Fallback(bytes);
}

export function base64ToBytes(value: string): Uint8Array {
  if (hasNativeFromBase64(Uint8Array)) {
    return Uint8Array.fromBase64(value);
  }

  return base64ToBytesFallback(value);
}
