import type { ComponentPropsWithoutRef, ReactNode } from "react";
import type { IconName } from "./iconNames";

/**
 * How heavy a glyph draws. A pack maps each weight to its nearest style; one
 * without weights draws every weight the same.
 */
export type IconWeight = "thin" | "light" | "regular" | "bold" | "fill";

/** The props every glyph accepts, whichever pack draws it. */
export interface IconGlyphProps extends ComponentPropsWithoutRef<"svg"> {
  /** An accessible title; without one the glyph is decorative. */
  alt?: string;
  color?: string;
  mirrored?: boolean;
  size?: number | string;
  weight?: IconWeight;
}

/**
 * A glyph from any pack, as a function component (Phosphor's and Lucide's
 * forwardRef icons qualify), so it also fills the window chrome's icon slots.
 */
export type IconGlyph = (props: IconGlyphProps) => ReactNode;

/** A glyph that draws `iconName` from the active icon pack. */
export type ThemedIcon = IconGlyph & { readonly iconName: IconName };
