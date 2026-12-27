import type {
  SeedFolder,
  SeedSpec,
} from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import { deriveSeedUuid } from "@tearleads/app-domain/providers/seed/seedAccount";
import { throwIfSeedAborted } from "@tearleads/app-domain/providers/seed/seedSession";
import { bytesToHex } from "@tearleads/crypto";
import {
  addFavoriteRecord,
  type FavoriteTarget,
} from "../../stores/favorites/favoritesModel";
import {
  getFavoritesStorageKey,
  getSeededFavoritesMarkerKey,
  loadLocalFavorites,
  saveLocalFavorites,
} from "../../stores/favorites/localFavoritesStorage";
import {
  loadStoredPreference,
  saveStoredPreference,
} from "../../utils/storedPreference";

const CONTINUITY_NAMESPACE = "tearleads.continuity";
const utf8Encoder = new TextEncoder();

function parseSeededFavoritesMarkers(stored: string | null): string[] {
  if (!stored) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    return [];
  }
  return [];
}

function readSeededFavoritesMarkers(markerKey: string): string[] {
  return loadStoredPreference(markerKey, parseSeededFavoritesMarkers);
}

function recordSeededFavoritesMarker(
  markerKey: string,
  markerValue: string,
): void {
  const existing = readSeededFavoritesMarkers(markerKey);
  if (existing.includes(markerValue)) return;
  saveStoredPreference(markerKey, JSON.stringify([...existing, markerValue]));
}

async function deriveSeedLocalId(
  signingPrivateKey: Uint8Array,
  rootId: string,
  datasetSha256: string,
  key: string,
): Promise<string> {
  const keyBytes =
    signingPrivateKey.byteLength === 0
      ? new Uint8Array(64)
      : new Uint8Array(signingPrivateKey);
  let hmacKey: CryptoKey;
  try {
    hmacKey = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { hash: "SHA-256", name: "HMAC" },
      false,
      ["sign"],
    );
  } finally {
    keyBytes.fill(0);
  }
  const mac = await crypto.subtle.sign(
    "HMAC",
    hmacKey,
    utf8Encoder.encode(
      `${CONTINUITY_NAMESPACE}/${rootId}/${datasetSha256}/${key}`,
    ),
  );
  return bytesToHex(new Uint8Array(mac));
}

interface FavoriteWalkScope {
  readonly datasetSha256: string;
  readonly rootId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly targets: FavoriteTarget[];
}

async function collectFavoriteDocumentList(
  scope: FavoriteWalkScope,
  items: readonly { readonly favorite?: true | undefined }[] | undefined,
  keyPrefix: string,
): Promise<void> {
  for (let index = 0; index < (items?.length ?? 0); index++) {
    if (!items?.[index]?.favorite) continue;
    scope.targets.push({
      kind: "document",
      localId: await deriveSeedLocalId(
        scope.signingPrivateKey,
        scope.rootId,
        scope.datasetSha256,
        `${keyPrefix}/${index}`,
      ),
    });
  }
}

async function collectFolderFavoriteTargets(
  scope: FavoriteWalkScope,
  folders: readonly SeedFolder[],
  parentId: string,
  prefix: string,
): Promise<void> {
  for (let folderIndex = 0; folderIndex < folders.length; folderIndex++) {
    const folder = folders[folderIndex];
    if (!folder) continue;
    const folderPrefix = `${prefix}folder/${folderIndex}`;
    const folderId = await deriveSeedUuid(
      scope.signingPrivateKey,
      CONTINUITY_NAMESPACE,
      `${parentId}/folder/${folder.name}`,
    );
    if (folder.favorite) {
      scope.targets.push({ containerId: folderId, kind: "container" });
    }
    await collectFavoriteDocumentList(
      scope,
      folder.notes,
      `${folderPrefix}/note`,
    );
    await collectFavoriteDocumentList(
      scope,
      folder.files,
      `${folderPrefix}/file`,
    );
    if (folder.folders?.length) {
      await collectFolderFavoriteTargets(
        scope,
        folder.folders,
        folderId,
        `${folderPrefix}/`,
      );
    }
  }
}

/**
 * Collects deterministic local favorite targets (`container` and `document`)
 * declared with `favorite: true` in a Continuity schema-v10 `SeedSpec`.
 */
export async function collectContinuityFavoriteTargets(input: {
  readonly datasetSha256: string;
  readonly rootId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly spec: SeedSpec;
}): Promise<ReadonlyArray<FavoriteTarget>> {
  const targets: FavoriteTarget[] = [];
  const scope: FavoriteWalkScope = {
    datasetSha256: input.datasetSha256,
    rootId: input.rootId,
    signingPrivateKey: input.signingPrivateKey,
    targets,
  };
  await collectFavoriteDocumentList(scope, input.spec.notes, "note");
  await collectFavoriteDocumentList(scope, input.spec.files, "file");
  if (input.spec.folders?.length) {
    await collectFolderFavoriteTargets(
      scope,
      input.spec.folders,
      input.rootId,
      "",
    );
  }
  return targets;
}

/**
 * Idempotently merges Continuity `favorite: true` containers and documents into
 * the local identity's favorites storage without overwriting user pins.
 */
export async function seedLocalContinuityFavorites(input: {
  readonly datasetSha256: string;
  readonly nowIso?: string | undefined;
  readonly rootId: string;
  readonly signal?: AbortSignal | undefined;
  readonly signingFingerprint: string;
  readonly signingPrivateKey: Uint8Array;
  readonly spec: SeedSpec;
}): Promise<number> {
  throwIfSeedAborted(input.signal);
  const markerKey = getSeededFavoritesMarkerKey(input.signingFingerprint);
  const markerValue = `${input.rootId}:${input.datasetSha256}`;
  if (readSeededFavoritesMarkers(markerKey).includes(markerValue)) {
    return 0;
  }
  const targets = await collectContinuityFavoriteTargets(input);
  throwIfSeedAborted(input.signal);
  if (targets.length === 0) {
    recordSeededFavoritesMarker(markerKey, markerValue);
    return 0;
  }
  const storageKey = getFavoritesStorageKey(input.signingFingerprint);
  const existing = loadLocalFavorites(storageKey);
  let next = existing;
  const addedAt = input.nowIso ?? new Date().toISOString();
  for (const target of targets) {
    next = addFavoriteRecord(next, target, addedAt);
  }
  if (next.length !== existing.length) {
    saveLocalFavorites(storageKey, next);
  }
  recordSeededFavoritesMarker(markerKey, markerValue);
  return next.length - existing.length;
}
