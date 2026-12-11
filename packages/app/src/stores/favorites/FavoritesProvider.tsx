import type {
  EngineSliceParamsMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import {
  addFavoriteRecord,
  type FavoriteRecord,
  type FavoriteTarget,
  getFavoriteKey,
  getFavoriteRecordKey,
  removeFavoriteRecord,
  toggleFavoriteRecord,
} from "./favoritesModel";
import {
  getFavoritesStorageKey,
  loadLocalFavorites,
  saveLocalFavorites,
  subscribeLocalFavorites,
} from "./localFavoritesStorage";

export type { FavoriteRecord, FavoriteTarget } from "./favoritesModel";
export { getFavoriteRecordKey } from "./favoritesModel";

export interface FavoritesContextValue {
  readonly addFavorite: (target: FavoriteTarget) => void;
  /**
   * Live SQLite-backed Rust `"favorites"` ViewModel slice when `EngineProvider`
   * has an open `EngineClient`, or `null` when running in legacy mode.
   */
  readonly engineSlice: EngineSliceView<"favorites"> | null;
  readonly favorites: ReadonlyArray<FavoriteRecord>;
  readonly isFavorite: (target: FavoriteTarget) => boolean;
  readonly removeFavorite: (target: FavoriteTarget) => void;
  readonly toggleFavorite: (target: FavoriteTarget) => void;
}

const FavoritesContext = createContext<FavoritesContextValue | null>(null);
const EMPTY_FAVORITES: ReadonlyArray<FavoriteRecord> = [];

interface ScopedFavoritesState {
  readonly favorites: ReadonlyArray<FavoriteRecord>;
  readonly storageKey: string | null;
}

function readFavoritesForKey(
  storageKey: string | null,
): ReadonlyArray<FavoriteRecord> {
  return storageKey === null ? EMPTY_FAVORITES : loadLocalFavorites(storageKey);
}

function useScopedLocalFavorites(storageKey: string | null) {
  const [state, setState] = useState<ScopedFavoritesState>(() => ({
    favorites: readFavoritesForKey(storageKey),
    storageKey,
  }));

  const favorites =
    state.storageKey === storageKey
      ? state.favorites
      : readFavoritesForKey(storageKey);
  const stateRef = useRef<ScopedFavoritesState>({ favorites, storageKey });
  stateRef.current = { favorites, storageKey };

  useEffect(() => {
    const initial = readFavoritesForKey(storageKey);
    stateRef.current = { favorites: initial, storageKey };
    setState({ favorites: initial, storageKey });
    if (storageKey === null) {
      return undefined;
    }

    return subscribeLocalFavorites(storageKey, (next) => {
      if (
        stateRef.current.storageKey === storageKey &&
        stateRef.current.favorites === next
      ) {
        return;
      }
      stateRef.current = { favorites: next, storageKey };
      setState({ favorites: next, storageKey });
    });
  }, [storageKey]);

  const applyUpdate = useCallback(
    (
      updater: (
        current: ReadonlyArray<FavoriteRecord>,
      ) => ReadonlyArray<FavoriteRecord>,
    ) => {
      if (storageKey === null) {
        return;
      }
      const base =
        stateRef.current.storageKey === storageKey
          ? stateRef.current.favorites
          : readFavoritesForKey(storageKey);
      const next = updater(base);
      if (next === base && stateRef.current.storageKey === storageKey) {
        return;
      }
      stateRef.current = { favorites: next, storageKey };
      setState({ favorites: next, storageKey });
      saveLocalFavorites(storageKey, next);
    },
    [storageKey],
  );

  return { applyUpdate, favorites };
}

/**
 * Local-storage-backed favorites provider for one scope id.
 * When `scopeId` is null (e.g. before an identity has settled), reads return
 * empty and writes are ignored rather than persisting to a shared fallback key.
 */
export function FavoritesStorageProvider({
  children,
  scopeId,
}: PropsWithChildren<{ readonly scopeId: string | null }>) {
  const storageKey = scopeId ? getFavoritesStorageKey(scopeId) : null;
  const { applyUpdate, favorites } = useScopedLocalFavorites(storageKey);

  const favoritesSliceParams = useMemo<
    EngineSliceParamsMap["favorites"]
  >(() => {
    const containerIds: string[] = [];
    const documentLocalIds: string[] = [];
    for (const record of favorites) {
      if (record.kind === "container") {
        containerIds.push(record.id);
      } else {
        documentLocalIds.push(record.id);
      }
    }
    return { containerIds, documentLocalIds };
  }, [favorites]);
  const engineSlice = useOptionalEngineSlice("favorites", favoritesSliceParams);

  const favoriteKeys = useMemo(
    () => new Set(favorites.map(getFavoriteRecordKey)),
    [favorites],
  );

  const isFavorite = useCallback(
    (target: FavoriteTarget) => favoriteKeys.has(getFavoriteKey(target)),
    [favoriteKeys],
  );

  const addFavorite = useCallback(
    (target: FavoriteTarget) => {
      applyUpdate((current) => addFavoriteRecord(current, target));
    },
    [applyUpdate],
  );

  const removeFavorite = useCallback(
    (target: FavoriteTarget) => {
      applyUpdate((current) => removeFavoriteRecord(current, target));
    },
    [applyUpdate],
  );

  const toggleFavorite = useCallback(
    (target: FavoriteTarget) => {
      applyUpdate((current) => toggleFavoriteRecord(current, target));
    },
    [applyUpdate],
  );

  const value = useMemo<FavoritesContextValue>(
    () => ({
      addFavorite,
      engineSlice,
      favorites,
      isFavorite,
      removeFavorite,
      toggleFavorite,
    }),
    [
      addFavorite,
      engineSlice,
      favorites,
      isFavorite,
      removeFavorite,
      toggleFavorite,
    ],
  );

  return (
    <FavoritesContext.Provider value={value}>
      {children}
    </FavoritesContext.Provider>
  );
}

/**
 * Runtime-scoped favorites provider mounted inside `AppRuntimeProvider`.
 * Tracks favorites locally per settled identity fingerprint until synced
 * settings and favorites are introduced.
 */
export function FavoritesProvider({ children }: PropsWithChildren) {
  const appData = useTearleadsRuntime();
  const scopeId = appData.crypto.signingFingerprint ?? null;

  return (
    <FavoritesStorageProvider scopeId={scopeId}>
      {children}
    </FavoritesStorageProvider>
  );
}

export function useFavorites(): FavoritesContextValue {
  const context = useContext(FavoritesContext);
  if (!context) {
    throw new Error("useFavorites must be used within a FavoritesProvider.");
  }
  return context;
}

export function useOptionalFavorites(): FavoritesContextValue | null {
  return useContext(FavoritesContext);
}
