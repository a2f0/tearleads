import { ThemeInvertIcon } from "@tearleads/windowing/theme";
import type { IconGlyphProps } from "../../iconGlyph";

// The color theme's invert mark, drawn by the windowing package on Phosphor's
// 256-unit grid. It has no weights or mirror image, so those props drop.
export function ThemeInvertGlyph({
  alt,
  children: _children,
  mirrored: _mirrored,
  weight: _weight,
  ...svgProps
}: IconGlyphProps) {
  if (alt) {
    return (
      <ThemeInvertIcon {...svgProps} aria-hidden={false} role="img">
        <title>{alt}</title>
      </ThemeInvertIcon>
    );
  }
  return <ThemeInvertIcon {...svgProps} />;
}
