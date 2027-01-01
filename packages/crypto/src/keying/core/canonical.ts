import { isPlainObject } from "@tearleads/validators/isPlainObject";
import {
  absorbSha256,
  finishSha256,
  SHA256_STREAM_START,
} from "../../primitives/hashClient";
import { bytesToHex } from "../../primitives/hex";
import type { DocumentContentRecordMetadataInput } from "../writeHeader/writeHeaderTypes";
import { canonicalClient } from "./canonicalClient";
import type {
  KeyingCanonicalJson,
  KeyingCanonicalPayload,
} from "./canonicalJsonTypes";
import { canonicalJsonPieces, MAX_INLINE_JSON_LENGTH } from "./canonicalPieces";
import { throwCoreRefusal } from "./coreRefusal";
import type { KeyingHashDomain } from "./keyingHashDomains";
import { compareCanonicalStrings, throwVerification } from "./shared";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const SHA256_DIGEST_BYTES = 32;
const DOCUMENT_PLAINTEXT_HASH_DOMAIN =
  "tearleads.document.content-record-plaintext";

/**
 * The deepest nesting of arrays and objects canonical JSON may have, which is
 * `MAX_CANONICAL_JSON_DEPTH` of `@tearleads/core`. Signed artifacts nest fewer
 * than twenty levels. The bound also ends the walk of a value that contains
 * itself. For a domain frame it bounds the payload: the frame around it is one
 * level more, and is hashed or signed, never read back.
 */
export const MAX_CANONICAL_JSON_DEPTH = 128;

/*
 * Canonical JSON is produced by `@tearleads/core`, which reads a JSON text. A
 * JSON text cannot say what only a JavaScript value can be: an undefined
 * property, an array hole, an object that is not plain, a value that contains
 * itself, negative zero (`JSON.stringify` writes `0`), a number that is not
 * finite (it writes `null`), or a lone surrogate. The guard below refuses
 * those, and copies what it accepts so that the text handed to the core is the
 * text of exactly the value it checked: each property is read once, and the
 * copy holds plain data only.
 */

type PathSegment = number | string;

interface GuardContext {
  readonly label: string;
  /** Where the walk is, for the label of a refusal. Empty at the root. */
  readonly path: PathSegment[];
  readonly sortKeys: boolean;
}

function refuseAt(context: GuardContext, problem: string): never {
  let label = context.label;
  for (const segment of context.path) {
    label += typeof segment === "number" ? `[${segment}]` : `.${segment}`;
  }
  throwVerification("invalid_shape", `${label}${problem}`);
}

function guardArray(
  value: readonly unknown[],
  context: GuardContext,
): KeyingCanonicalJson[] {
  const items: KeyingCanonicalJson[] = [];
  // A hole reads as undefined, which is refused like any other undefined.
  for (let index = 0; index < value.length; index += 1) {
    context.path.push(index);
    items.push(guardValue(value[index], context));
    context.path.pop();
  }
  return items;
}

function guardObject(
  value: Record<string, unknown>,
  context: GuardContext,
): { [key: string]: KeyingCanonicalJson } {
  const keys = Object.keys(value);
  if (context.sortKeys) {
    keys.sort(compareCanonicalStrings);
  }
  const entries: [string, KeyingCanonicalJson][] = [];
  for (const key of keys) {
    if (!key.isWellFormed()) {
      refuseAt(context, " property name must be well-formed Unicode");
    }
    const item = value[key];
    context.path.push(key);
    if (item === undefined) {
      refuseAt(context, " is undefined");
    }
    entries.push([key, guardValue(item, context)]);
    context.path.pop();
  }
  // `fromEntries` defines own properties, so a "__proto__" key stays a key.
  return Object.fromEntries(entries);
}

function guardValue(
  value: unknown,
  context: GuardContext,
): KeyingCanonicalJson {
  if (typeof value === "string") {
    if (!value.isWellFormed()) {
      refuseAt(context, " must be well-formed Unicode");
    }
    return value;
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      refuseAt(context, " contains a non-finite number");
    }
    if (Object.is(value, -0)) {
      refuseAt(context, " contains negative zero");
    }
    return value;
  }

  const isArray = Array.isArray(value);
  if (!isArray && !isPlainObject(value)) {
    refuseAt(context, " must be canonical JSON");
  }
  if (context.path.length >= MAX_CANONICAL_JSON_DEPTH) {
    refuseAt(
      context,
      ` nests more than ${MAX_CANONICAL_JSON_DEPTH} levels deep`,
    );
  }
  return isArray ? guardArray(value, context) : guardObject(value, context);
}

/**
 * Checks that `value` is canonical JSON and returns a copy of it with every
 * object's keys in canonical order. `label` names the value in a refusal.
 */
export function normalizeCanonicalJsonValue(
  value: unknown,
  label: string,
): KeyingCanonicalJson {
  return guardValue(value, { label, path: [], sortKeys: true });
}

/** The guard's copy of a domain frame's payload. The frame is the object
 * `{ domain, payload }`, so a refusal names the payload as its property. */
function guardDomainPayload(payload: unknown): KeyingCanonicalJson {
  if (payload === undefined) {
    throwVerification("invalid_shape", "payload.payload is undefined");
  }
  return guardValue(payload, {
    label: "payload.payload",
    path: [],
    sortKeys: false,
  });
}

function canonicalize(json: string): string {
  const { outcome } = canonicalClient.canonicalizeJson({ json });
  return outcome.case === "canonicalJson"
    ? outcome.value
    : throwCoreRefusal(outcome.value);
}

function domainFrame(domain: KeyingHashDomain, json: string): Uint8Array {
  const { outcome } = canonicalClient.keyingDomainFrame({ domain, json });
  return outcome.case === "frame"
    ? outcome.value
    : throwCoreRefusal(outcome.value);
}

/** How the core ends the frame of a `null` payload: the payload, then `}`. */
const NULL_PAYLOAD_END = "null}";

/**
 * The frame of a payload too long to hand over whole, as its pieces: what the
 * core writes before a payload, the payload's own pieces, and the closing
 * brace.
 */
function domainFramePieces(
  domain: KeyingHashDomain,
  payload: KeyingCanonicalJson,
  json: string,
): string[] {
  const frame = TEXT_DECODER.decode(domainFrame(domain, "null"));
  if (!frame.endsWith(NULL_PAYLOAD_END)) {
    throw new Error("@tearleads/core framed a payload in an unknown layout");
  }
  return [
    frame.slice(0, -NULL_PAYLOAD_END.length),
    ...canonicalJsonPieces(payload, json, canonicalize),
    "}",
  ];
}

/**
 * SHA-256 of the pieces' UTF-8. Text is encoded and handed to the core a
 * slice at a time, so neither side holds a long piece's bytes at once, and
 * short pieces are gathered so that each is not a call of its own.
 */
function sha256OfPieces(pieces: readonly string[]): Uint8Array {
  let state = SHA256_STREAM_START;
  const absorb = (text: string) => {
    for (let start = 0; start < text.length; ) {
      let end = Math.min(start + MAX_INLINE_JSON_LENGTH, text.length);
      // A surrogate pair is one character: it is not encoded in two halves.
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) {
        end -= 1;
      }
      const next = absorbSha256(
        state,
        TEXT_ENCODER.encode(text.slice(start, end)),
      );
      if (next !== state) {
        state.fill(0);
      }
      state = next;
      start = end;
    }
  };
  try {
    let gathered = "";
    for (const piece of pieces) {
      gathered += piece;
      if (gathered.length >= MAX_INLINE_JSON_LENGTH) {
        absorb(gathered);
        gathered = "";
      }
    }
    absorb(gathered);
    return finishSha256(state, new Uint8Array(0));
  } finally {
    state.fill(0);
  }
}

/**
 * The bytes a keying signature covers: canonical JSON of
 * `{ domain, payload }`, encoded as UTF-8.
 */
export function encodeDomainPayload(
  domain: KeyingHashDomain,
  payload: KeyingCanonicalJson,
): Uint8Array {
  const guarded = guardDomainPayload(payload);
  const json = JSON.stringify(guarded);
  return json.length <= MAX_INLINE_JSON_LENGTH
    ? domainFrame(domain, json)
    : TEXT_ENCODER.encode(domainFramePieces(domain, guarded, json).join(""));
}

/**
 * Canonical JSON of `{ domain, payload }` as UTF-8, for the domains the core
 * does not frame: what a seal authenticates as additional data, a key
 * derivation takes as its info, or a device signs.
 */
export function keyingDomainBytes(
  domain: string,
  payload: KeyingCanonicalJson,
): Uint8Array<ArrayBuffer> {
  return TEXT_ENCODER.encode(serializeKeyingCanonicalJson({ domain, payload }));
}

/**
 * Canonical JSON of `value`: object keys in UTF-16 code unit order, strings
 * and numbers as `JSON.stringify` spells them, and no whitespace.
 */
export function serializeKeyingCanonicalJson(
  value: KeyingCanonicalJson,
): string {
  const guarded = guardValue(value, {
    label: "payload",
    path: [],
    sortKeys: false,
  });
  const json = JSON.stringify(guarded);
  return json.length <= MAX_INLINE_JSON_LENGTH
    ? canonicalize(json)
    : canonicalJsonPieces(guarded, json, canonicalize).join("");
}

/**
 * Lowercase hex SHA-256 of `encodeDomainPayload(domain, payload)`. The digest
 * is computed synchronously; the promise is the signature callers were
 * written against. A payload of ordinary size is hashed in one call into the
 * core, and a longer one as its pieces, in bounded slices.
 */
export async function computeKeyingDomainHash(
  domain: KeyingHashDomain,
  payload: KeyingCanonicalJson,
): Promise<string> {
  const guarded = guardDomainPayload(payload);
  const json = JSON.stringify(guarded);
  if (json.length > MAX_INLINE_JSON_LENGTH) {
    return bytesToHex(sha256OfPieces(domainFramePieces(domain, guarded, json)));
  }
  const { outcome } = canonicalClient.keyingDomainHash({ domain, json });
  if (outcome.case !== "digest") {
    return throwCoreRefusal(outcome.value);
  }
  if (outcome.value.byteLength !== SHA256_DIGEST_BYTES) {
    throw new Error("@tearleads/core answered with a digest of the wrong size");
  }
  return bytesToHex(outcome.value);
}

export function documentContentRecordMetadata(
  input: DocumentContentRecordMetadataInput,
): KeyingCanonicalPayload<DocumentContentRecordMetadataInput> & {
  readonly recordKind: "loro_update";
  readonly version: 1;
} {
  return {
    version: 1,
    recordKind: "loro_update",
    documentId: input.documentId,
    updateId: input.updateId,
    partialStartVersionVector: input.partialStartVersionVector,
    partialEndVersionVector: input.partialEndVersionVector,
    dependencyVersionVector: input.dependencyVersionVector,
    plaintextHash: input.plaintextHash,
  };
}

export async function computeDocumentContentRecordMetadataHash(
  input: DocumentContentRecordMetadataInput,
): Promise<string> {
  return computeKeyingDomainHash(
    "tearleads.document.content-record-metadata",
    documentContentRecordMetadata(input),
  );
}

export async function computeDocumentContentRecordCiphertextHash(
  encryptedData: string,
): Promise<string> {
  return computeKeyingDomainHash(
    "tearleads.document.content-record-ciphertext",
    encryptedData,
  );
}

/**
 * HMAC-SHA256 of the domain-framed plaintext under a WebCrypto key. The key is
 * not extractable, so this tag is computed by WebCrypto and not by
 * `@tearleads/core`, which would need the key's bytes.
 */
export async function computeDocumentContentRecordPlaintextHash(
  plaintext: Uint8Array,
  plaintextHashKey: CryptoKey,
): Promise<string> {
  const domain = TEXT_ENCODER.encode(DOCUMENT_PLAINTEXT_HASH_DOMAIN);
  const input = new Uint8Array(4 + domain.byteLength + plaintext.byteLength);
  new DataView(input.buffer).setUint32(0, domain.byteLength, false);
  input.set(domain, 4);
  input.set(plaintext, 4 + domain.byteLength);
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", plaintextHashKey, input),
  );
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
