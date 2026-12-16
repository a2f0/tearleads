import {
  unwrapContainerKekParentWrap,
  unwrapContentKeyFromContainerKek,
  unwrapDek,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type {
  CachedContentKeyBundle,
  ForgedSpanEntry,
  ForgeryInterceptorState,
} from "./engineDeviceTypes";
import { encryptAndSignForgedUpdate } from "./forgeOutgoingUpdateCrypto";

export type { ForgedSpanEntry, ForgeryInterceptorState };

export function createForgeryInterceptorState(): ForgeryInterceptorState {
  return {
    containerKeksByEpochId: new Map(),
    contentKeyBundlesByDocId: new Map(),
    forgedByUpdateId: new Map(),
    groupMemberEnvelopes: [],
  };
}

function readField(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

function readStr(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

function readNum(obj: Record<string, unknown>, key: string): number | null {
  const val = obj[key];
  return typeof val === "number" && Number.isSafeInteger(val) ? val : null;
}

function recordContainerKeks(
  state: ForgeryInterceptorState,
  keks: unknown,
): void {
  if (!Array.isArray(keks)) return;
  for (const kek of keks) {
    if (!isPlainObject(kek)) continue;
    const containerId = readStr(kek, "containerId");
    const containerKeyEpochId = readStr(kek, "containerKeyEpochId");
    const rawWraps = readField(kek, "wraps");
    if (!containerId || !containerKeyEpochId || !Array.isArray(rawWraps)) {
      continue;
    }
    state.containerKeksByEpochId.set(containerKeyEpochId, {
      containerId,
      containerKeyEpochId,
      wraps: rawWraps.filter(isPlainObject),
    });
  }
}

function recordContentKeyBundle(
  state: ForgeryInterceptorState,
  rawBundle: unknown,
): void {
  if (!isPlainObject(rawBundle)) return;
  const documentId = readStr(rawBundle, "documentId");
  const contentKeyEpoch = readNum(rawBundle, "contentKeyEpoch");
  const rawTargets = readField(rawBundle, "targets");
  if (!documentId || contentKeyEpoch === null || !Array.isArray(rawTargets)) {
    return;
  }
  state.contentKeyBundlesByDocId.set(documentId, {
    contentKeyEpoch,
    documentId,
    targets: rawTargets.filter(isPlainObject),
  });
}

function recordDocumentProjectionResults(
  state: ForgeryInterceptorState,
  results: ReadonlyArray<unknown>,
): void {
  for (const item of results) {
    if (!isPlainObject(item)) continue;
    const proj = readField(item, "projection");
    if (!isPlainObject(proj)) continue;
    recordContentKeyBundle(state, readField(proj, "contentKeyBundle"));
    const paths = readField(proj, "authorizingContainerPaths");
    if (!Array.isArray(paths)) continue;
    for (const path of paths) {
      if (isPlainObject(path)) {
        recordContainerKeks(state, readField(path, "containerKeks"));
      }
    }
  }
}

function recordContainerProjectionResults(
  state: ForgeryInterceptorState,
  results: ReadonlyArray<unknown>,
): void {
  for (const item of results) {
    if (!isPlainObject(item)) continue;
    const proj = readField(item, "projection");
    if (!isPlainObject(proj)) continue;
    recordContainerKeks(state, readField(proj, "containerKeks"));
    const metaDoc = readField(item, "metadataDocument");
    if (isPlainObject(metaDoc)) {
      recordContentKeyBundle(state, readField(metaDoc, "contentKeyBundle"));
    }
  }
}

export function recordProjectionResponseForForgery(
  state: ForgeryInterceptorState,
  url: string,
  body: unknown,
): void {
  if (state.forgedByUpdateId.size === 0 || !isPlainObject(body)) return;
  const results = readField(body, "results");
  if (!Array.isArray(results)) return;
  if (url.includes("/documents/writer-projections/query")) {
    recordDocumentProjectionResults(state, results);
  } else if (url.includes("/containers/writer-projections/query")) {
    recordContainerProjectionResults(state, results);
  }
}

export function recordGroupPolicyResponseForForgery(
  state: ForgeryInterceptorState,
  body: unknown,
): void {
  if (state.forgedByUpdateId.size === 0 || !isPlainObject(body)) return;
  const rawPolicy = readField(body, "policy");
  const rawBundle = readField(body, "bundle");
  const bundle = isPlainObject(rawPolicy)
    ? rawPolicy
    : isPlainObject(rawBundle)
      ? rawBundle
      : body;
  const collect = (raw: unknown) => {
    const list = isPlainObject(raw) ? readField(raw, "envelopes") : raw;
    if (!Array.isArray(list)) return;
    for (const env of list) {
      if (isPlainObject(env)) state.groupMemberEnvelopes.push(env);
    }
  };
  collect(readField(bundle, "currentMemberEnvelopes"));
  const prev = readField(bundle, "previousStates");
  if (Array.isArray(prev)) {
    for (const entry of prev) {
      if (isPlainObject(entry)) collect(readField(entry, "memberEnvelopes"));
    }
  }
}

async function unwrapGroupSecretKeys(
  state: ForgeryInterceptorState,
  userSecretKeys: ReadonlyArray<Uint8Array>,
): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for (const env of state.groupMemberEnvelopes) {
    const keyFingerprint = readStr(env, "memberKeyFingerprint");
    const kemCipherText = readStr(env, "kemCipherText");
    const wrappedKey = readStr(env, "wrappedKey");
    if (!keyFingerprint || !kemCipherText || !wrappedKey) continue;
    for (const secretKey of userSecretKeys) {
      try {
        out.push(
          await unwrapDek(
            [
              {
                kemCipherText: base64ToBytes(kemCipherText),
                keyFingerprint,
                wrappedKey: base64ToBytes(wrappedKey),
              },
            ],
            secretKey,
          ),
        );
        break;
      } catch {
        // Try next secret key.
      }
    }
  }
  return out;
}

async function tryUnwrapDirectWrap(
  wrap: Record<string, unknown>,
  directSecretKeys: ReadonlyArray<Uint8Array>,
): Promise<Uint8Array | null> {
  const recipientKind = readField(wrap, "recipientKind");
  if (recipientKind !== "user" && recipientKind !== "group") {
    return null;
  }
  const keyFingerprint = readStr(wrap, "recipientKeyFingerprint");
  const kemCipherText = readStr(wrap, "kemCipherText");
  const wrappedKey = readStr(wrap, "wrappedKey");
  if (!keyFingerprint || !kemCipherText || !wrappedKey) return null;
  const entry = {
    kemCipherText: base64ToBytes(kemCipherText),
    keyFingerprint,
    wrappedKey: base64ToBytes(wrappedKey),
  };
  for (const secretKey of directSecretKeys) {
    try {
      return await unwrapDek([entry], secretKey);
    } catch {
      // Try next secret key.
    }
  }
  return null;
}

async function tryUnwrapParentWrap(
  wrap: Record<string, unknown>,
  keks: ReadonlyMap<string, Uint8Array>,
): Promise<Uint8Array | null> {
  if (readField(wrap, "recipientKind") !== "container") return null;
  const parentContainerId = readStr(wrap, "recipientId");
  const parentEpochId = readStr(wrap, "recipientKeyEpochId");
  const kemCipherText = readStr(wrap, "kemCipherText");
  const wrappedKey = readStr(wrap, "wrappedKey");
  const parentKeyMaterial = parentEpochId ? keks.get(parentEpochId) : undefined;
  if (
    !parentContainerId ||
    !kemCipherText ||
    !wrappedKey ||
    !parentKeyMaterial
  ) {
    return null;
  }
  try {
    return await unwrapContainerKekParentWrap({
      kemCipherText,
      parentContainerId,
      parentKeyMaterial,
      wrappedKey,
    });
  } catch {
    return null;
  }
}

async function unwrapDirectContainerKeks(
  state: ForgeryInterceptorState,
  directSecretKeys: ReadonlyArray<Uint8Array>,
  keks: Map<string, Uint8Array>,
): Promise<void> {
  for (const [epochId, entry] of state.containerKeksByEpochId) {
    for (const wrap of entry.wraps) {
      const unwrapped = await tryUnwrapDirectWrap(wrap, directSecretKeys);
      if (unwrapped) {
        keks.set(epochId, unwrapped);
        break;
      }
    }
  }
}

async function unwrapAllContainerKeks(
  state: ForgeryInterceptorState,
  userSecretKeys: ReadonlyArray<Uint8Array>,
): Promise<Map<string, Uint8Array>> {
  const groupSecretKeys = await unwrapGroupSecretKeys(state, userSecretKeys);
  const keks = new Map<string, Uint8Array>();
  await unwrapDirectContainerKeks(
    state,
    [...userSecretKeys, ...groupSecretKeys],
    keks,
  );
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const [epochId, entry] of state.containerKeksByEpochId) {
      if (keks.has(epochId)) continue;
      for (const wrap of entry.wraps) {
        const unwrapped = await tryUnwrapParentWrap(wrap, keks);
        if (unwrapped) {
          keks.set(epochId, unwrapped);
          progressed = true;
          break;
        }
      }
    }
  }
  return keks;
}

async function unwrapDocumentDek(
  bundle: CachedContentKeyBundle,
  keks: ReadonlyMap<string, Uint8Array>,
): Promise<Uint8Array | null> {
  for (const target of bundle.targets) {
    const containerId = readStr(target, "containerId");
    const containerKeyEpochId = readStr(target, "containerKeyEpochId");
    const wrappedKey = readStr(target, "wrappedKey");
    if (!containerId || !containerKeyEpochId || !wrappedKey) continue;
    const containerKek = keks.get(containerKeyEpochId);
    if (!containerKek) continue;
    try {
      return await unwrapContentKeyFromContainerKek({
        binding: {
          containerId,
          containerKeyEpochId,
          contentKeyEpoch: bundle.contentKeyEpoch,
          kind: "Document",
          objectId: bundle.documentId,
        },
        containerKek,
        envelope: {
          wrappedKey,
          wrappingMetadata: readField(target, "wrappingMetadata"),
        },
      });
    } catch {
      // Try next target.
    }
  }
  return null;
}

function parseSyncRequestUpdates(
  rawBody: string,
  state: ForgeryInterceptorState,
): {
  readonly parsed: Record<string, unknown>;
  readonly updates: unknown[];
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const rawUpdates = isPlainObject(parsed)
    ? readField(parsed, "outgoingUpdates")
    : null;
  if (!isPlainObject(parsed) || !Array.isArray(rawUpdates)) {
    return null;
  }
  const hasMatch = rawUpdates.some((entry) => {
    const id = isPlainObject(entry) ? readField(entry, "id") : null;
    return typeof id === "string" && state.forgedByUpdateId.has(id);
  });
  return hasMatch ? { parsed, updates: rawUpdates } : null;
}

async function rewriteForgedUpdateList(
  updates: ReadonlyArray<unknown>,
  state: ForgeryInterceptorState,
  dek: Uint8Array,
  signingPrivateKey: Uint8Array,
): Promise<{ readonly mutated: boolean; readonly nextUpdates: unknown[] }> {
  let mutated = false;
  const nextUpdates: unknown[] = [];
  for (const entry of updates) {
    const rawId = isPlainObject(entry) ? readField(entry, "id") : null;
    const forged =
      typeof rawId === "string" ? state.forgedByUpdateId.get(rawId) : undefined;
    const rewritten =
      isPlainObject(entry) && forged
        ? await encryptAndSignForgedUpdate({
            dek,
            forged,
            original: entry,
            signingPrivateKey,
          })
        : null;
    if (rewritten) {
      nextUpdates.push(rewritten);
      mutated = true;
    } else {
      nextUpdates.push(entry);
    }
  }
  return { mutated, nextUpdates };
}

export async function maybeForgeSyncRequestBody(input: {
  readonly rawBody: string;
  readonly signingPrivateKey: Uint8Array | null;
  readonly state: ForgeryInterceptorState;
  readonly url: string;
  readonly userSecretKeys: ReadonlyArray<Uint8Array>;
}): Promise<string> {
  const { rawBody, signingPrivateKey, state, url, userSecretKeys } = input;
  if (state.forgedByUpdateId.size === 0 || !signingPrivateKey) return rawBody;
  const match = /\/documents\/([^/]+)\/sync(?:\?|$)/u.exec(url);
  if (!match?.[1]) return rawBody;
  const req = parseSyncRequestUpdates(rawBody, state);
  if (!req) return rawBody;
  const bundle = state.contentKeyBundlesByDocId.get(
    decodeURIComponent(match[1]),
  );
  if (!bundle) return rawBody;
  const dek = await unwrapDocumentDek(
    bundle,
    await unwrapAllContainerKeks(state, userSecretKeys),
  );
  if (!dek) return rawBody;
  const { mutated, nextUpdates } = await rewriteForgedUpdateList(
    req.updates,
    state,
    dek,
    signingPrivateKey,
  );
  return mutated
    ? JSON.stringify({ ...req.parsed, outgoingUpdates: nextUpdates })
    : rawBody;
}
