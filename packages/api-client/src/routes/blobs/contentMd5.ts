import { bytesToBase64 } from "@tearleads/encoding";

// RFC 1321 MD5 table: floor(2^32 * |sin(i + 1)|) for i = 0..63, stored as
// signed 32-bit integers for bitwise operations.
const MD5_K = new Int32Array([
  -680876936, -389564586, 606105819, -1044525330, -176418897, 1200080426,
  -1473231341, -45705983, 1770035416, -1958414417, -42063, -1990404162,
  1804603682, -40341101, -1502002290, 1236535329, -165796510, -1069501632,
  643717713, -373897302, -701558691, 38016083, -660478335, -405537848,
  568446438, -1019803690, -187363961, 1163531501, -1444681467, -51403784,
  1735328473, -1926607734, -378558, -2022574463, 1839030562, -35309556,
  -1530992060, 1272893353, -155497632, -1094730640, 681279174, -358537222,
  -722521979, 76029189, -640364487, -421815835, 530742520, -995338651,
  -198630844, 1126891415, -1416354905, -57434055, 1700485571, -1894986606,
  -1051523, -2054922799, 1873313359, -30611744, -1560198380, 1309151649,
  -145523070, -1120210379, 718787259, -343485551,
]);

const MD5_SHIFTS = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5,
  9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11,
  16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15,
  21,
]);

const MD5_WORD_INDEX = new Uint8Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 1, 6, 11, 0, 5, 10, 15,
  4, 9, 14, 3, 8, 13, 2, 7, 12, 5, 8, 11, 14, 1, 4, 7, 10, 13, 0, 3, 6, 9, 12,
  15, 2, 0, 7, 14, 5, 12, 3, 10, 1, 8, 15, 6, 13, 4, 11, 2, 9,
]);

function roundF(index: number, b: number, c: number, d: number): number {
  if (index < 16) return (b & c) | (~b & d);
  if (index < 32) return (d & b) | (~d & c);
  if (index < 48) return b ^ c ^ d;
  return c ^ (b | ~d);
}

function transformBlock(
  state: Int32Array,
  view: DataView,
  offset: number,
  words: Int32Array,
): void {
  for (let word = 0; word < 16; word += 1) {
    words[word] = view.getInt32(offset + word * 4, true);
  }

  let a = state[0] ?? 0;
  let b = state[1] ?? 0;
  let c = state[2] ?? 0;
  let d = state[3] ?? 0;

  for (let index = 0; index < 64; index += 1) {
    const f = roundF(index, b, c, d);
    const wordIndex = MD5_WORD_INDEX[index] ?? 0;
    const shift = MD5_SHIFTS[index] ?? 0;
    const sum = (a + f + (MD5_K[index] ?? 0) + (words[wordIndex] ?? 0)) | 0;
    const rotated = (sum << shift) | (sum >>> (32 - shift));
    a = d;
    d = c;
    c = b;
    b = (b + rotated) | 0;
  }

  state[0] = ((state[0] ?? 0) + a) | 0;
  state[1] = ((state[1] ?? 0) + b) | 0;
  state[2] = ((state[2] ?? 0) + c) | 0;
  state[3] = ((state[3] ?? 0) + d) | 0;
}

/**
 * RFC 1321 MD5 digest. Kept private to this blob-route helper and never
 * re-exported from the package root; used strictly for S3/R2 `Content-MD5`
 * integrity headers on already-encrypted multipart blob parts.
 */
function md5(bytes: Uint8Array): Uint8Array {
  const state = new Int32Array([
    0x67452301, -0x10325477, -0x67452302, 0x10325476,
  ]);
  const words = new Int32Array(16);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fullBlocksEnd = bytes.byteLength & ~63;

  for (let offset = 0; offset < fullBlocksEnd; offset += 64) {
    transformBlock(state, view, offset, words);
  }

  const tailLength = bytes.byteLength - fullBlocksEnd;
  const paddedLength = tailLength < 56 ? 64 : 128;
  const tail = new Uint8Array(paddedLength);
  tail.set(bytes.subarray(fullBlocksEnd));
  tail[tailLength] = 0x80;

  const tailView = new DataView(tail.buffer);
  tailView.setUint32(paddedLength - 8, (bytes.byteLength << 3) >>> 0, true);
  tailView.setUint32(
    paddedLength - 4,
    Math.floor(bytes.byteLength / 0x2000_0000) >>> 0,
    true,
  );

  for (let offset = 0; offset < paddedLength; offset += 64) {
    transformBlock(state, tailView, offset, words);
  }

  const digest = new Uint8Array(16);
  const digestView = new DataView(digest.buffer);
  for (let index = 0; index < 4; index += 1) {
    digestView.setInt32(index * 4, state[index] ?? 0, true);
  }
  return digest;
}

export function contentMd5Base64(bytes: Uint8Array): string {
  return bytesToBase64(md5(bytes));
}
