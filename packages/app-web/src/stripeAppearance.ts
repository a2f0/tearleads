import type { DirectCheckoutAppearance } from "@tearleads/client-sdk";

/**
 * Whether the resolved surface is dark, so the Payment Element's BASE theme can
 * match. Classifies the computed `rgb(...)`/`rgba(...)` form via a Rec. 601 luma
 * threshold. Callers pass the value through {@link toStripeColor} first, so an
 * sRGB `color(srgb …)` surface arrives here already converted to `rgb(...)`; any
 * form that conversion leaves untouched — the `#ffffff` fallback, or a non-sRGB
 * `oklch(...)`/`lab(...)` — does not match and falls back to light rather than
 * being misread by the numeric channel extraction.
 */
function isDarkSurface(colorBackground: string): boolean {
  if (!/^rgba?\(/i.test(colorBackground.trim())) {
    return false;
  }
  const channels = colorBackground.match(/[\d.]+/g);
  if (!channels || channels.length < 3) {
    return false;
  }
  // A fully transparent surface (`rgba(0, 0, 0, 0)`, e.g. an unresolved token)
  // has no colour of its own; reading its r/g/b would misread it as black-dark,
  // so treat alpha 0 as light.
  if (channels.length >= 4 && Number(channels[3]) === 0) {
    return false;
  }
  const r = Number(channels[0]);
  const g = Number(channels[1]);
  const b = Number(channels[2]);
  return 0.299 * r + 0.587 * g + 0.114 * b < 128;
}

/**
 * Stripe's Appearance API parses only the legacy colour forms — hex, `rgb()`,
 * `rgba()`. Recent browsers serialize `color-mix()` / `color()` tokens as
 * `color(srgb r g b[ / a])` with 0–1 channels, and Stripe rejects that value
 * outright: it dropped the input border AND knocked the card-number icon back
 * onto the light base theme despite `theme: "night"` (dark-on-dark). Our tokens
 * all resolve in the sRGB space (`color-mix(in srgb, …)` over hex), so convert
 * that one modern form back to `rgb()` / `rgba()`. Anything already in a legacy
 * form, or in a colour space we do not convert (oklch, lab, display-p3), passes
 * through untouched — Stripe would still reject the latter, but no token
 * produces it today.
 */
function toStripeColor(value: string): string {
  const trimmed = value.trim();
  const srgb =
    /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+)\s*)?\)$/i.exec(
      trimmed,
    );
  if (!srgb) {
    return trimmed;
  }
  // A successful match guarantees groups 1–3, so `raw` is never actually
  // undefined; the `| undefined` only satisfies noUncheckedIndexedAccess (an
  // absent group would clamp to NaN, which no serialization produces).
  const channel = (raw: string | undefined): number =>
    Math.round(Math.min(1, Math.max(0, Number(raw))) * 255);
  const r = channel(srgb[1]);
  const g = channel(srgb[2]);
  const b = channel(srgb[3]);
  if (srgb[4] === undefined) {
    return `rgb(${r}, ${g}, ${b})`;
  }
  const alpha = Math.min(1, Math.max(0, Number(srgb[4])));
  return `rgba(${r}, ${g}, ${b}, ${Math.round(alpha * 100) / 100})`;
}

/**
 * Maps the app's resolved theme tokens onto Stripe's Appearance API. Values
 * must be concrete CSS (not `var(--…)`) because the element renders in a
 * cross-origin iframe that cannot read this document's custom properties, and
 * every colour is run through {@link toStripeColor} so a `color(srgb …)` token
 * never reaches Stripe as an unparseable value.
 */
export function toStripeAppearance(appearance: DirectCheckoutAppearance) {
  const colorBackground = toStripeColor(appearance.colorBackground);
  const colorText = toStripeColor(appearance.colorText);
  const colorTextSecondary = toStripeColor(appearance.colorTextSecondary);
  const colorDanger = toStripeColor(appearance.colorDanger);
  const colorPrimary = toStripeColor(appearance.colorPrimary);
  const colorBorder = toStripeColor(appearance.colorBorder);
  return {
    // Base theme by mode. The Payment Element's built-in defaults come from
    // this base, and our variable overrides only refine on top. Keeping
    // "stripe" (a LIGHT base) on a dark surface left the card icon dark-on-dark;
    // "night" gives it the light-tuned defaults a dark surface needs.
    theme: isDarkSurface(colorBackground)
      ? ("night" as const)
      : ("stripe" as const),
    variables: {
      colorBackground,
      colorText,
      colorTextSecondary,
      colorDanger,
      colorPrimary,
      // Pin the icon colour explicitly. The card-number field's icon comes from
      // the base theme, and it stayed dark even under "night"; tying it to the
      // text colour makes it track the surface in both modes rather than
      // trusting the theme default.
      colorIcon: colorText,
      fontFamily: appearance.fontFamily,
      fontSizeBase: appearance.fontSizeBase,
      borderRadius: appearance.borderRadius,
    },
    rules: {
      ".Input": {
        border: `1px solid ${colorBorder}`,
        paddingTop: appearance.inputPaddingBlock,
        paddingBottom: appearance.inputPaddingBlock,
        boxShadow: "none",
      },
      ".Input:focus": {
        border: `1px solid ${colorPrimary}`,
        outline: "none",
        boxShadow: "none",
      },
      ".Label": { color: colorTextSecondary },
    },
  };
}
