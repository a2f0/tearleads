# Icons

The app draws every icon through an **icon pack**, so the whole app, window
chrome included, can switch icon sets the way it switches color themes.

## Icon theme

[`iconNames.ts`](iconNames.ts) is the theme vocabulary: one name for every
glyph the app and its window chrome draw (`trash`, `folder-open`, `x`, ...).
Code never imports an icon library directly. It takes a component from
[`themedIcons.ts`](themedIcons.ts), which draws its name with the active pack:

```tsx
import { TrashIcon } from "../components/icons/themedIcons";

<TrashIcon aria-hidden size={16} weight="regular" />;
```

Each component is stable and carries its `iconName`, so it can sit in
module-level tables such as [`MINI_APP_ICONS`](../../mini-apps/catalog.ts) or a
document type's `createIcon`.
[`IconPackProvider`](../../theme/IconPackProvider.tsx), mounted once in
[`Layout`](../../shell/layout/Layout.tsx), holds the user's choice of pack
(persisted under `tearleads.iconPack.choice`) and fills the windowing package's
`WindowingIconsProvider` from it. Outside the provider, as in most tests, icons
draw with the default pack. Settings > General lists the installed packs once
there are two.

## Stored icons

Folders and documents store a picked icon as a namespaced id,
`<namespace>:<name>`, whose shape `@tearleads/validators/iconId` owns:

- `<pack>:<name>`, such as `phosphor:rocket-launch`, names an icon from a
  pack's catalog. It draws from that pack whichever pack is active, so a
  picked icon never changes under the user.
- `theme:<name>` names a glyph in the theme vocabulary and follows the active
  pack. System folders store these (`theme:trash`, `theme:address-book`).
- No value means the subject's default: the theme's folder glyph, or the
  document kind's `createIcon`.

[`storedIcon.tsx`](storedIcon.tsx) resolves an id to a component. An id whose
pack is not installed, or whose name the pack lacks, draws the subject's
default and stays stored, so the picker can offer to reset it. The
[picker](BundledIconPicker.tsx) browses the active pack's catalog.

## Installing a pack

A pack is an [`IconPack`](iconPack.ts): an `id` (its namespace), a `label`, a
glyph for every vocabulary name, and a catalog of pickable icons that loads on
first use. [Phosphor](packs/phosphor/phosphorPack.ts) is the default, with a
catalog generated from `@phosphor-icons/react` by
`scripts/generateBundledIcons.ts`.

1. Add a directory under [`packs/`](packs) whose module exports the pack. Its
   `glyphs` record must name every [`IconName`](iconNames.ts), so TypeScript
   reports a missing one.
2. Pick an `id` for good: stored icons name it. `theme` is reserved.
3. Append the pack to `INSTALLED_ICON_PACKS` in
   [`installedIconPacks.ts`](packs/installedIconPacks.ts).

Adding a glyph to the vocabulary means adding its name to `iconNames.ts`, a
glyph for it to every pack, and a component for it to `themedIcons.ts`.
