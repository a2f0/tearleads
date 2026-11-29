import type { IconGlyphProps, ThemedIcon } from "./iconGlyph";
import type { IconName } from "./iconNames";
import { useActiveIconPack } from "./iconPackContext";

const themedIconCache = new Map<IconName, ThemedIcon>();

/**
 * The component that draws `name` with the active icon pack. One stable
 * component per name, so it can sit in module-level tables and memoized
 * elements, and switching packs re-renders it in place.
 */
export function themedIcon(name: IconName): ThemedIcon {
  const cached = themedIconCache.get(name);
  if (cached) {
    return cached;
  }
  function Themed(props: IconGlyphProps) {
    const Glyph = useActiveIconPack().glyphs[name];
    return <Glyph {...props} />;
  }
  Themed.displayName = `ThemedIcon(${name})`;
  const created: ThemedIcon = Object.assign(Themed, { iconName: name });
  themedIconCache.set(name, created);
  return created;
}
