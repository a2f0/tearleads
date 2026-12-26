import type {
  SeedFolder,
  SeedSpec,
} from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import { deriveSeedUuid } from "@tearleads/app-domain/providers/seed/seedAccount";
import { bytesToHex, hmacSha256 } from "@tearleads/crypto";
import {
  addFavoriteRecord,
  type FavoriteTarget,
} from "../../stores/favorites/favoritesModel";
import {
  getFavoritesStorageKey,
  loadLocalFavorites,
  saveLocalFavorites,
} from "../../stores/favorites/localFavoritesStorage";

const CONTINUITY_NAMESPACE = "tearleads.continuity";

function deriveSeedLocalId(
  signingPrivateKey: Uint8Array,
  rootId: string,
  datasetSha256: string,
  key: string,
): string {
  return bytesToHex(
    hmacSha256(
      signingPrivateKey,
      `${CONTINUITY_NAMESPACE}/${rootId}/${datasetSha256}/${key}`,
    ),
  );
}

interface FavoriteWalkScope {
  readonly datasetSha256: string;
  readonly rootId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly targets: FavoriteTarget[];
}

function collectFavoriteDocumentList(
  scope: FavoriteWalkScope,
  items: readonly { readonly favorite?: true | undefined }[] | undefined,
  keyPrefix: string,
): void {
  for (let index = 0; index < (items?.length ?? 0); index++) {
    if (!items?.[index]?.favorite) continue;
    scope.targets.push({
      kind: "document",
      localId: deriveSeedLocalId(
        scope.signingPrivateKey,
        scope.rootId,
        scope.datasetSha256,
        `${keyPrefix}/${index}`,
      ),
    });
  }
}

function collectFolderFavoriteTargets(
  scope: FavoriteWalkScope,
  folders: readonly SeedFolder[],
  parentId: string,
  prefix: string,
): void {
  for (let folderIndex = 0; folderIndex < folders.length; folderIndex++) {
    const folder = folders[folderIndex];
    if (!folder) continue;
    const folderPrefix = `${prefix}folder/${folderIndex}`;
    const folderId = deriveSeedUuid(
      scope.signingPrivateKey,
      CONTINUITY_NAMESPACE,
      `${parentId}/folder/${folder.name}`,
    );
    if (folder.favorite) {
      scope.targets.push({ containerId: folderId, kind: "container" });
    }
    collectFavoriteDocumentList(scope, folder.notes, `${folderPrefix}/note`);
    collectFavoriteDocumentList(scope, folder.files, `${folderPrefix}/file`);
    if (folder.folders?.length) {
      collectFolderFavoriteTargets(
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
 * declared with `favorite: true` in a Continuity schema-v9 `SeedSpec`.
 */
export function collectContinuityFavoriteTargets(input: {
  readonly datasetSha256: string;
  readonly rootId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly spec: SeedSpec;
}): ReadonlyArray<FavoriteTarget> {
  const targets: FavoriteTarget[] = [];
  const scope: FavoriteWalkScope = {
    datasetSha256: input.datasetSha256,
    rootId: input.rootId,
    signingPrivateKey: input.signingPrivateKey,
    targets,
  };
  collectFavoriteDocumentList(scope, input.spec.notes, "note");
  collectFavoriteDocumentList(scope, input.spec.files, "file");
  if (input.spec.folders?.length) {
    collectFolderFavoriteTargets(scope, input.spec.folders, input.rootId, "");
  }
  return targets;
}

/**
 * Idempotently merges Continuity `favorite: true` containers and documents into
 * the local identity's favorites storage without overwriting user pins.
 */
export function seedLocalContinuityFavorites(input: {
  readonly datasetSha256: string;
  readonly nowIso?: string | undefined;
  readonly rootId: string;
  readonly signingFingerprint: string;
  readonly signingPrivateKey: Uint8Array;
  readonly spec: SeedSpec;
}): number {
  const targets = collectContinuityFavoriteTargets(input);
  if (targets.length === 0) return 0;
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
  return next.length - existing.length;
}
