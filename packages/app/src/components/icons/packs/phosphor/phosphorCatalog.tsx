import { GENERATED_BUNDLED_ICON_SLUGS_CSV } from "../../generatedBundledIconSlugs";
import type { GeneratedBundledIconTuple } from "../../generatedBundledIcons";
import type { IconGlyph, IconGlyphProps } from "../../iconGlyph";
import type { IconCatalogEntry, IconPackCatalog } from "../../iconPack";

// Every Phosphor icon, generated from @phosphor-icons/react by
// scripts/generateBundledIcons.ts at its regular and light weights. The path
// data loads as its own chunk (app-web emits it as a separate asset) the first
// time the picker or a picked icon needs it.

let nameSetCache: ReadonlySet<string> | null = null;

function getNameSet(): ReadonlySet<string> {
  if (!nameSetCache) {
    nameSetCache = new Set(GENERATED_BUNDLED_ICON_SLUGS_CSV.split(","));
  }
  return nameSetCache;
}

// Draws one catalog icon the way Phosphor's own components do: a 256-unit
// filled path, with the light geometry for the thin and light weights.
function createCatalogGlyph(regularPath: string, lightPath: string): IconGlyph {
  function PhosphorCatalogGlyph({
    alt,
    children,
    color,
    mirrored,
    size,
    weight,
    ...svgProps
  }: IconGlyphProps) {
    // The bundle carries the regular and light paths only, so bold and fill
    // draw regular, and thin draws light.
    const pathData =
      weight === "light" || weight === "thin" ? lightPath : regularPath;
    const sharedSvgProps = {
      fill: color ?? "currentColor",
      height: size,
      transform: mirrored ? "scale(-1, 1)" : undefined,
      viewBox: "0 0 256 256",
      width: size,
      xmlns: "http://www.w3.org/2000/svg",
      ...svgProps,
    };
    if (alt) {
      return (
        <svg {...sharedSvgProps}>
          <title>{alt}</title>
          {children}
          <path d={pathData} />
        </svg>
      );
    }
    return (
      <svg aria-hidden="true" {...sharedSvgProps}>
        {children}
        <path d={pathData} />
      </svg>
    );
  }
  return PhosphorCatalogGlyph;
}

function toCatalogEntry([
  name,
  label,
  regularPath,
  lightPath,
]: GeneratedBundledIconTuple): IconCatalogEntry {
  return {
    Glyph: createCatalogGlyph(regularPath, lightPath),
    label,
    name,
    searchText: `${label.toLowerCase()} ${name}`,
  };
}

export const PHOSPHOR_CATALOG: IconPackCatalog = {
  has: (name) => getNameSet().has(name),
  load: () =>
    import("../../generatedBundledIcons")
      .then(({ loadGeneratedBundledIcons }) => loadGeneratedBundledIcons())
      .then((tuples) => tuples.map(toCatalogEntry)),
};
