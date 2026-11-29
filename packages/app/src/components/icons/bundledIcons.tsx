import { IconContext, type IconProps } from "@phosphor-icons/react";
import { type ComponentType, useContext, useEffect, useState } from "react";
import { GENERATED_BUNDLED_ICON_SLUGS_CSV } from "./generatedBundledIconSlugs";
import type { GeneratedBundledIconTuple } from "./generatedBundledIcons";

export type BundledIconComponent = ComponentType<IconProps>;

export interface BundledIconDescriptor {
  readonly label: string;
  readonly lightPath: string;
  readonly regularPath: string;
  readonly searchText: string;
  readonly slug: string;
}

export interface BundledIconCatalog {
  readonly bySlug: ReadonlyMap<string, BundledIconDescriptor>;
  readonly icons: ReadonlyArray<BundledIconDescriptor>;
}

export type BundledIconCatalogState =
  | { readonly status: "idle" }
  | {
      readonly promise: Promise<BundledIconCatalog>;
      readonly status: "loading";
    }
  | { readonly catalog: BundledIconCatalog; readonly status: "ready" }
  | { readonly status: "error" };

let slugSetCache: ReadonlySet<string> | null = null;
let catalogState: BundledIconCatalogState = { status: "idle" };
const catalogListeners = new Set<() => void>();
const fallbackComponentCache = new WeakMap<
  BundledIconComponent,
  Map<string, BundledIconComponent>
>();
const plainComponentCache = new Map<string, BundledIconComponent>();

function getBundledIconSlugSet(): ReadonlySet<string> {
  if (!slugSetCache) {
    slugSetCache = new Set(GENERATED_BUNDLED_ICON_SLUGS_CSV.split(","));
  }
  return slugSetCache;
}

function setCatalogState(next: BundledIconCatalogState): void {
  catalogState = next;
  for (const listener of catalogListeners) {
    listener();
  }
}

function subscribeBundledIconCatalog(listener: () => void): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

function getBundledIconCatalogSnapshot(): BundledIconCatalogState {
  return catalogState;
}

function toDescriptor([
  slug,
  label,
  regularPath,
  lightPath,
]: GeneratedBundledIconTuple): BundledIconDescriptor {
  return {
    label,
    lightPath,
    regularPath,
    searchText: `${label.toLowerCase()} ${slug}`,
    slug,
  };
}

export function loadBundledIconCatalog(): Promise<BundledIconCatalog> {
  if (catalogState.status === "ready") {
    return Promise.resolve(catalogState.catalog);
  }
  if (catalogState.status === "loading") {
    return catalogState.promise;
  }

  const load = import("./generatedBundledIcons")
    .then(({ GENERATED_BUNDLED_ICONS }) => {
      const icons = GENERATED_BUNDLED_ICONS.map(toDescriptor);
      const bySlug = new Map(icons.map((icon) => [icon.slug, icon]));
      const catalog: BundledIconCatalog = { bySlug, icons };
      setCatalogState({ catalog, status: "ready" });
      return catalog;
    })
    .catch((error: unknown) => {
      setCatalogState({ status: "error" });
      throw error;
    });
  setCatalogState({ promise: load, status: "loading" });
  return load;
}

export function useBundledIconCatalog(): BundledIconCatalogState {
  const [state, setState] = useState<BundledIconCatalogState>(
    getBundledIconCatalogSnapshot,
  );

  useEffect(() => {
    const sync = () => setState(getBundledIconCatalogSnapshot());
    const unsubscribe = subscribeBundledIconCatalog(sync);
    sync();
    // Only auto-start from idle; a failed load stays in error until the user
    // explicitly retries so remounting virtual rows cannot hammer a failed chunk.
    if (getBundledIconCatalogSnapshot().status === "idle") {
      void loadBundledIconCatalog().catch(() => undefined);
    }
    return unsubscribe;
  }, []);

  return state;
}

export function normalizeBundledIconSlug(
  slug: string | null | undefined,
): string | null {
  if (typeof slug !== "string") {
    return null;
  }

  const normalized = slug.trim().toLowerCase();
  if (normalized.length === 0 || !getBundledIconSlugSet().has(normalized)) {
    return null;
  }

  return normalized;
}

export function formatBundledIconLabel(slug: string): string {
  return slug
    .split("-")
    .map((word) =>
      word.length > 0 ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : "",
    )
    .join(" ");
}

export function getLoadedBundledIconDescriptor(
  slug: string | null | undefined,
): BundledIconDescriptor | null {
  if (catalogState.status !== "ready") {
    return null;
  }
  const normalized = normalizeBundledIconSlug(slug);
  return normalized
    ? (catalogState.catalog.bySlug.get(normalized) ?? null)
    : null;
}

export interface BundledIconGlyphProps extends IconProps {
  readonly icon: BundledIconDescriptor;
}

export function BundledIconGlyph({
  alt,
  children,
  color,
  icon,
  mirrored,
  size,
  weight,
  ...svgProps
}: BundledIconGlyphProps) {
  const {
    color: contextColor = "currentColor",
    mirrored: contextMirrored = false,
    size: contextSize,
    weight: contextWeight = "regular",
    ...contextSvgProps
  } = useContext(IconContext);
  const resolvedWeight = weight ?? contextWeight;
  const pathData =
    resolvedWeight === "light" ? icon.lightPath : icon.regularPath;
  const resolvedSize = size ?? contextSize;
  const resolvedColor = color ?? contextColor;
  const isMirrored = mirrored ?? contextMirrored;

  const sharedSvgProps = {
    fill: resolvedColor,
    height: resolvedSize,
    transform: isMirrored ? "scale(-1, 1)" : undefined,
    viewBox: "0 0 256 256",
    width: resolvedSize,
    xmlns: "http://www.w3.org/2000/svg",
    ...contextSvgProps,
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

function getComponentCache(
  fallbackComponent: BundledIconComponent | undefined,
): Map<string, BundledIconComponent> {
  if (!fallbackComponent) {
    return plainComponentCache;
  }
  const existing = fallbackComponentCache.get(fallbackComponent);
  if (existing) {
    return existing;
  }
  const created = new Map<string, BundledIconComponent>();
  fallbackComponentCache.set(fallbackComponent, created);
  return created;
}

export function getBundledIconComponent(
  slug: string | null | undefined,
  fallbackComponent?: BundledIconComponent | undefined,
): BundledIconComponent | null {
  const normalized = normalizeBundledIconSlug(slug);
  if (!normalized) {
    return null;
  }

  const cache = getComponentCache(fallbackComponent);
  const cached = cache.get(normalized);
  if (cached) {
    return cached;
  }

  const resolvedSlug = normalized;
  const Fallback = fallbackComponent;
  function BundledIcon(props: IconProps) {
    const state = useBundledIconCatalog();
    const descriptor =
      state.status === "ready"
        ? (state.catalog.bySlug.get(resolvedSlug) ?? null)
        : null;
    if (descriptor) {
      return <BundledIconGlyph {...props} icon={descriptor} />;
    }
    if (Fallback) {
      return <Fallback {...props} />;
    }
    const {
      alt,
      children,
      color,
      mirrored,
      size,
      weight: _weight,
      ...svgProps
    } = props;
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
        </svg>
      );
    }
    return (
      <svg aria-hidden="true" {...sharedSvgProps}>
        {children}
      </svg>
    );
  }
  BundledIcon.displayName = `BundledIcon(${resolvedSlug})`;
  cache.set(resolvedSlug, BundledIcon);
  return BundledIcon;
}

export function filterBundledIcons(
  icons: ReadonlyArray<BundledIconDescriptor>,
  query: string,
): ReadonlyArray<BundledIconDescriptor> {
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
