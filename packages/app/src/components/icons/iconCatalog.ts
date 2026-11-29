import { useEffect } from "react";
import { useTearleadsExternalValue } from "../../providers/sdk/useTearleadsSubscription";
import type { IconCatalogEntry, IconPack } from "./iconPack";

export interface IconCatalog {
  readonly byName: ReadonlyMap<string, IconCatalogEntry>;
  readonly icons: readonly IconCatalogEntry[];
}

export type IconCatalogState =
  | { readonly status: "idle" }
  | {
      readonly promise: Promise<IconCatalog>;
      readonly status: "loading";
    }
  | { readonly catalog: IconCatalog; readonly status: "ready" }
  | { readonly status: "error" };

const IDLE: IconCatalogState = { status: "idle" };
const catalogStates = new Map<IconPack, IconCatalogState>();
const catalogListeners = new Set<() => void>();

function getCatalogState(pack: IconPack): IconCatalogState {
  return catalogStates.get(pack) ?? IDLE;
}

function setCatalogState(pack: IconPack, next: IconCatalogState): void {
  catalogStates.set(pack, next);
  for (const listener of catalogListeners) {
    listener();
  }
}

function subscribeIconCatalogs(listener: () => void): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

/** Loads `pack`'s catalog once; concurrent callers share the one load. */
export function loadIconCatalog(pack: IconPack): Promise<IconCatalog> {
  const state = getCatalogState(pack);
  if (state.status === "ready") {
    return Promise.resolve(state.catalog);
  }
  if (state.status === "loading") {
    return state.promise;
  }

  const load = pack.catalog
    .load()
    .then((icons) => {
      const catalog: IconCatalog = {
        byName: new Map(icons.map((icon) => [icon.name, icon])),
        icons,
      };
      setCatalogState(pack, { catalog, status: "ready" });
      return catalog;
    })
    .catch((error: unknown) => {
      setCatalogState(pack, { status: "error" });
      throw error;
    });
  setCatalogState(pack, { promise: load, status: "loading" });
  return load;
}

/** `pack`'s catalog, starting its load the first time anything asks. */
export function useIconCatalog(pack: IconPack): IconCatalogState {
  const state = useTearleadsExternalValue(subscribeIconCatalogs, () =>
    getCatalogState(pack),
  );

  useEffect(() => {
    // Only auto-start from idle; a failed load stays in error until the user
    // explicitly retries so remounting virtual rows cannot hammer a failed chunk.
    if (getCatalogState(pack).status === "idle") {
      void loadIconCatalog(pack).catch(() => undefined);
    }
  }, [pack]);

  return state;
}

export function filterIconCatalog(
  icons: readonly IconCatalogEntry[],
  query: string,
): readonly IconCatalogEntry[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return icons;
  }

  return icons.filter((icon) =>
    tokens.every((token) => icon.searchText.includes(token)),
  );
}

/** "rocket-launch" -> "Rocket Launch", for a name with no catalog label. */
export function formatIconLabel(name: string): string {
  return name
    .split("-")
    .map((word) =>
      word.length > 0 ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : "",
    )
    .join(" ");
}
