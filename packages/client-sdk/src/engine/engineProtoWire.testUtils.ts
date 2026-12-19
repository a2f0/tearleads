function pbVarint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

export function pbBytes(field: number, bytes: Uint8Array | number[]): number[] {
  return [...pbVarint((field << 3) | 2), ...pbVarint(bytes.length), ...bytes];
}

export function pbStr(field: number, value: string): number[] {
  return pbBytes(field, new TextEncoder().encode(value));
}

export function pbVarintField(field: number, value: number): number[] {
  return [...pbVarint(field << 3), ...pbVarint(value)];
}

export function decodeRpcMethod(requestBytes: Uint8Array): string {
  if (requestBytes[0] !== 0x0a) return "";
  let pos = 1;
  let len = 0;
  let shift = 0;
  while (pos < requestBytes.length) {
    const b = requestBytes[pos++] ?? 0;
    len |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return new TextDecoder().decode(requestBytes.subarray(pos, pos + len));
}

/**
 * The first byte of the request message inside an encoded `RpcRequest`: the
 * tag of its first field, which for a `oneof` request names the case.
 */
export function decodeRpcPayloadTag(requestBytes: Uint8Array): number | null {
  if (requestBytes[0] !== 0x0a) return null;
  let pos = 1;
  let len = 0;
  let shift = 0;
  while (pos < requestBytes.length) {
    const b = requestBytes[pos++] ?? 0;
    len |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  pos += len;
  if (requestBytes[pos] !== 0x12) return null;
  pos += 1;
  while (pos < requestBytes.length && ((requestBytes[pos] ?? 0) & 0x80) !== 0) {
    pos += 1;
  }
  return requestBytes[pos + 1] ?? null;
}

export function rpcOk(payload: number[]): Uint8Array {
  return new Uint8Array(pbBytes(1, payload));
}

export function rpcErr(code: number, message: string): Uint8Array {
  return new Uint8Array(
    pbBytes(2, [...pbVarintField(1, code), ...pbStr(2, message)]),
  );
}
