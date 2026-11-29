import { IconContext, type IconProps } from "@phosphor-icons/react";
import { type ComponentType, useContext } from "react";
import {
  GENERATED_BUNDLED_ICONS,
  type GeneratedBundledIconTuple,
} from "./generatedBundledIcons";

export type BundledIconComponent = ComponentType<IconProps>;

export interface BundledIconDescriptor {
  readonly label: string;
  readonly lightPath: string;
  readonly regularPath: string;
  readonly searchText: string;
  readonly slug: string;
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

export const BUNDLED_ICONS: ReadonlyArray<BundledIconDescriptor> =
  GENERATED_BUNDLED_ICONS.map(toDescriptor);

export const BUNDLED_ICON_BY_SLUG: ReadonlyMap<string, BundledIconDescriptor> =
  new Map(BUNDLED_ICONS.map((icon) => [icon.slug, icon]));

const componentCache = new Map<string, BundledIconComponent>();

export function normalizeBundledIconSlug(
  slug: string | null | undefined,
): string | null {
  if (typeof slug !== "string") {
    return null;
  }

  const normalized = slug.trim().toLowerCase();
  if (normalized.length === 0 || !BUNDLED_ICON_BY_SLUG.has(normalized)) {
    return null;
  }

  return normalized;
}

export function getBundledIconDescriptor(
  slug: string | null | undefined,
): BundledIconDescriptor | null {
  const normalized = normalizeBundledIconSlug(slug);
  return normalized ? (BUNDLED_ICON_BY_SLUG.get(normalized) ?? null) : null;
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

export function getBundledIconComponent(
  slug: string | null | undefined,
): BundledIconComponent | null {
  const descriptor = getBundledIconDescriptor(slug);
  if (!descriptor) {
    return null;
  }

  const cached = componentCache.get(descriptor.slug);
  if (cached) {
    return cached;
  }

  const resolvedDescriptor = descriptor;
  function BundledIcon(props: IconProps) {
    return <BundledIconGlyph {...props} icon={resolvedDescriptor} />;
  }
  BundledIcon.displayName = `BundledIcon(${resolvedDescriptor.slug})`;
  componentCache.set(resolvedDescriptor.slug, BundledIcon);
  return BundledIcon;
}

export function filterBundledIcons(
  query: string,
): ReadonlyArray<BundledIconDescriptor> {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return BUNDLED_ICONS;
  }

  return BUNDLED_ICONS.filter((icon) =>
    tokens.every((token) => icon.searchText.includes(token)),
  );
}
