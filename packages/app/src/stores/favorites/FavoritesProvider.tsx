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
import { useAppHostConfig } from "../../providers/host/AppHostConfigProvider";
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
  readonly favorites: ReadonlyArray<FavoriteRecord>;
  readonly isFavorite: (target: FavoriteTarget) => boolean;
  readonly removeFavorite: (target: FavoriteTarget) => void;
  readonly toggleFavorite: (target: FavoriteTarget) => void;
}

const FavoritesContext = createContext<FavoritesContextValue | null>(null);

interface ScopedFavoritesState {
  readonly favorites: ReadonlyArray<FavoriteRecord>;
  readonly storageKey: string;
}

/**
 * Local-storage-backed favorites provider for one scope id.
 * Exported separately so unit tests can wrap mini-apps without mounting the
 * full SDK runtime stack.
 */
export function FavoritesStorageProvider({
  children,
  scopeId,
}: PropsWithChildren<{ readonly scopeId: string }>) {
  const storageKey = getFavoritesStorageKey(scopeId);
  const [state, setState] = useState<ScopedFavoritesState>(() => ({
    favorites: loadLocalFavorites(storageKey),
    storageKey,
  }));

  const favorites =
    state.storageKey === storageKey
      ? state.favorites
      : loadLocalFavorites(storageKey);
  const stateRef = useRef<ScopedFavoritesState>({ favorites, storageKey });
  stateRef.current = { favorites, storageKey };

  useEffect(() => {
    const initial = loadLocalFavorites(storageKey);
    stateRef.current = { favorites: initial, storageKey };
    setState({ favorites: initial, storageKey });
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
      const base =
        stateRef.current.storageKey === storageKey
          ? stateRef.current.favorites
          : loadLocalFavorites(storageKey);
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
      favorites,
      isFavorite,
      removeFavorite,
      toggleFavorite,
    }),
    [addFavorite, favorites, isFavorite, removeFavorite, toggleFavorite],
  );

  return (
    <FavoritesContext.Provider value={value}>
      {children}
    </FavoritesContext.Provider>
  );
}

/**
 * Runtime-scoped favorites provider mounted inside `AppRuntimeProvider`.
 * Tracks favorites locally per active identity/database scope until synced
 * settings and favorites are introduced.
 */
export function FavoritesProvider({ children }: PropsWithChildren) {
  const appData = useTearleadsRuntime();
  const hostConfig = useAppHostConfig();
  const scopeId =
    appData.crypto.signingFingerprint ??
    appData.infra.dbId ??
    hostConfig.localIdentityNamespace ??
    "default";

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
