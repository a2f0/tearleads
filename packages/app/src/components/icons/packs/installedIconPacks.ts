import type { IconPack } from "../iconPack";
import { PHOSPHOR_ICON_PACK } from "./phosphor/phosphorPack";

// The icon packs built into the app. Every pack here can draw the icon theme
// (Settings lists them once there are two) and draw icons picked from its
// catalog, whichever pack is active. The first is the default.
//
// Installing a pack:
//   1. Add a directory under packs/ whose module exports an IconPack: a
//      glyph for every IconName (iconNames.ts) and a catalog of pickable
//      icons, which should load lazily.
//   2. Give it a new id; ids are stored in folder and document icons
//      (`<id>:<name>`), so a pack keeps its id for good. `theme` is reserved.
//   3. Append it below.
export const INSTALLED_ICON_PACKS: readonly IconPack[] = [PHOSPHOR_ICON_PACK];

export const DEFAULT_ICON_PACK: IconPack = PHOSPHOR_ICON_PACK;

export function findIconPack(
  packs: readonly IconPack[],
  id: string | null | undefined,
): IconPack | undefined {
  return packs.find((pack) => pack.id === id);
}
