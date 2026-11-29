import { createContext, useContext } from "react";
import type { IconPack } from "./iconPack";
import {
  DEFAULT_ICON_PACK,
  INSTALLED_ICON_PACKS,
} from "./packs/installedIconPacks";

export interface IconPackContextValue {
  /** The pack drawing the icon theme: the user's choice, or the default. */
  readonly activePack: IconPack;
  /** Every installed pack, in the order the Settings picker lists them. */
  readonly packs: readonly IconPack[];
  /** Records an installed pack as the user's choice. */
  readonly setActivePack: (id: string) => void;
}

// Outside an IconPackProvider (a component rendered standalone, as in most
// tests) icons draw with the default pack and there is no choice to make.
const DEFAULT_ICON_PACK_CONTEXT: IconPackContextValue = {
  activePack: DEFAULT_ICON_PACK,
  packs: INSTALLED_ICON_PACKS,
  setActivePack: () => undefined,
};

export const IconPackContext = createContext<IconPackContextValue>(
  DEFAULT_ICON_PACK_CONTEXT,
);

export function useIconPacks(): IconPackContextValue {
  return useContext(IconPackContext);
}

export function useActiveIconPack(): IconPack {
  return useContext(IconPackContext).activePack;
}
