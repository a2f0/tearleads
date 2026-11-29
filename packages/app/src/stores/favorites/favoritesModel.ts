export type FavoriteKind = "container" | "document";

export type FavoriteTarget =
  | { readonly containerId: string; readonly kind: "container" }
  | { readonly kind: "document"; readonly localId: string };

export interface FavoriteRecord {
  readonly addedAt: string;
  readonly id: string;
  readonly kind: FavoriteKind;
}

export function getFavoriteRecordKey(
  record: Pick<FavoriteRecord, "id" | "kind">,
): string {
  return `${record.kind}:${record.id}`;
}

export function getFavoriteKey(target: FavoriteTarget): string {
  return target.kind === "container"
    ? `container:${target.containerId}`
    : `document:${target.localId}`;
}

function favoriteTargetToRecord(
  target: FavoriteTarget,
  addedAt: string = new Date().toISOString(),
): FavoriteRecord {
  return target.kind === "container"
    ? { addedAt, id: target.containerId, kind: "container" }
    : { addedAt, id: target.localId, kind: "document" };
}

export function hasFavorite(
  favorites: ReadonlyArray<FavoriteRecord>,
  target: FavoriteTarget,
): boolean {
  const targetKey = getFavoriteKey(target);
  return favorites.some((item) => getFavoriteRecordKey(item) === targetKey);
}

export function addFavoriteRecord(
  favorites: ReadonlyArray<FavoriteRecord>,
  target: FavoriteTarget,
  addedAt: string = new Date().toISOString(),
): ReadonlyArray<FavoriteRecord> {
  if (hasFavorite(favorites, target)) {
    return favorites;
  }

  return [...favorites, favoriteTargetToRecord(target, addedAt)];
}

export function removeFavoriteRecord(
  favorites: ReadonlyArray<FavoriteRecord>,
  target: FavoriteTarget,
): ReadonlyArray<FavoriteRecord> {
  const targetKey = getFavoriteKey(target);
  const next = favorites.filter(
    (item) => getFavoriteRecordKey(item) !== targetKey,
  );
  return next.length === favorites.length ? favorites : next;
}

export function toggleFavoriteRecord(
  favorites: ReadonlyArray<FavoriteRecord>,
  target: FavoriteTarget,
  addedAt: string = new Date().toISOString(),
): ReadonlyArray<FavoriteRecord> {
  return hasFavorite(favorites, target)
    ? removeFavoriteRecord(favorites, target)
    : addFavoriteRecord(favorites, target, addedAt);
}

function isFavoriteKind(value: unknown): value is FavoriteKind {
  return value === "container" || value === "document";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function readOwnProperty(value: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

export function parseFavoriteRecords(
  stored: string | null,
): ReadonlyArray<FavoriteRecord> {
  if (!stored) {
    return [];
  }

  try {
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) {
      return [];
    }

    const seenKeys = new Set<string>();
    const records: FavoriteRecord[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const kind = readOwnProperty(entry, "kind");
      const id = readOwnProperty(entry, "id");
      const addedAt = readOwnProperty(entry, "addedAt");
      if (!isFavoriteKind(kind) || !isNonEmptyString(id)) {
        continue;
      }
      const normalized: FavoriteRecord = {
        addedAt: isNonEmptyString(addedAt) ? addedAt : "",
        id,
        kind,
      };
      const key = getFavoriteRecordKey(normalized);
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      records.push(normalized);
    }

    return records;
  } catch {
    return [];
  }
}
