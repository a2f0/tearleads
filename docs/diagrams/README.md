# Documentation diagrams

The SVG diagrams the documentation embeds. GitHub and the website's Markdown
pages show them as images, and the website's security page draws some inline,
so each file carries its own `<style>` block. That block is generated from the
website's theme, so every diagram uses the site's colors and type in both light
and dark. Never edit it by hand.

## Add or change a diagram

1. Start from the [skeleton](#skeleton) or a similar diagram. Style elements
   only through the [classes](#classes); place and shape them with attributes
   such as `x`, `y`, `width`, `rx`, `d`, `text-anchor`, and `transform`.
2. Run `bun run generate:diagrams`. For each diagram it writes the `<style>`
   block for the classes it uses, sets the root `font-family` to the site's
   font stack, and names its ids after the file.
3. Run `bun run lint:diagrams`, which `check:fast` also runs. It fails when a
   diagram is out of date or breaks a [rule](#rules) the generator cannot
   repair.
4. Open the SVG in a browser in light and dark mode, and check that no label
   touches or crosses its box. Text widths vary by browser and font, so leave
   at least 4 units between the end of the longest line and the box edge, and
   8 where the layout allows.
5. Embed it with a relative Markdown image, such as
   `![Alt text that states what it shows](diagrams/name.svg)`.

## Rules

- The root `<svg>` sets `xmlns`, `width`, `height`, and `viewBox="0 0 W H"`,
  with `width` and `height` equal to `W` and `H`.
- A `<title>` names the diagram and is its accessible name.
- The first element drawn is a full-size `<rect width="W" height="H"
  class="canvas"/>`.
- Color, line, and type come only from the vocabulary classes: no other
  classes, and no attributes such as `fill`, `stroke`, `style`, `opacity`,
  `font-size`, or `letter-spacing`. The website restyles a diagram through its
  classes, and dark mode reaches nothing else.
- Attribute values use double quotes.
- Ids are unique. The generator renames arrowhead markers to `<file>-arrow`
  and `<file>-key-arrow` and gives any other id a `<file>-` prefix, so several
  diagrams can share a page.
- Text positions assume the vocabulary's sizes: box titles (`name`) are 14
  units, headings (`colhead`) 13, and most other text 12. Keep the type scale
  instead of resizing text for one diagram.

`bun run lint:diagrams` enforces these, apart from the type scale, which the
generator writes. Three more conventions it does not check:

- Headings are shown in capitals, so keep variables such as `e` or `n` out of
  them.
- Draw 600 units wide unless the content needs a narrow (about 360) or wide
  (about 720) canvas. The website inlines only diagrams at most 600 wide,
  which keeps their 12-unit labels at its 13px text floor.
- Add a `<desc>` that says what the diagram shows, unless every page that
  draws it inline captions it.

## Classes

[`docsDiagram.css`](../../packages/website/src/styles/docsDiagram.css) defines
the vocabulary and how each class looks.

| Class | Element | Use |
| --- | --- | --- |
| `canvas` | `rect` | Full-size background. |
| `band` | `rect` | Background of a lane, row, or group. |
| `rule` | `line`, `g` | Separator between lanes or columns. |
| `box` | `rect` | A component, record, or step. |
| `kbox` | `rect` | Key material, drawn dashed. |
| `edge` | `path`, `line` | A call, data flow, or lookup, with the `<file>-arrow` marker. |
| `kedge` | `path`, `line` | A key derivation, wrap, or unwrap, drawn dashed, with the `<file>-key-arrow` marker. |
| `arrowhead`, `arrowhead-key` | marker `path` | The arrowheads of `edge` and `kedge`. |
| `step`, `stepnum` | `circle`, `text` | A numbered step badge and its number. |
| `colhead` | `text` | Column or section heading, shown in capitals. |
| `sub` | `text` | Subtitle beside the diagram heading. |
| `lane`, `lanesub` | `text` | Lane title and its subtitle. |
| `name` | `text` | Box title, including one that is an identifier. |
| `meta` | `text` | Secondary text. |
| `mono` | `text` | Identifiers, paths, and code in a box's body. |
| `key`, `keymono` | `text` | Key names, in sans-serif or monospace. |
| `elabel` | `text` | Label on an `edge`. |
| `klabel` | `text` | Label on a `kedge` or other key note, in italics. |
| `foothead`, `foot` | `text`, `g` | Footnote or legend heading and its text. |

## Where the look comes from

| What | Source |
| --- | --- |
| Class rules: which role colors what, sizes, weights, dashes | [`docsDiagram.css`](../../packages/website/src/styles/docsDiagram.css) |
| Roles mapped to site tokens | `siteDocsDiagramTheme` in [`docsDiagram.ts`](../../packages/website/src/docsDiagram.ts) |
| Token values for light and dark | [`tokens.css`](../../packages/website/src/styles/tokens.css) |
| Generator and check | [`syncDocsDiagrams.ts`](../../packages/website/scripts/syncDocsDiagrams.ts) |

To change how every diagram looks, change those sources and run
`bun run generate:diagrams`; a changed token fails `bun run lint:diagrams` until
you do. The site is grayscale: key material differs from lookups by its dashed
line, not by hue.

Drawn inline by [`DocsDiagram.astro`](../../packages/website/src/components/DocsDiagram.astro),
a diagram follows the site's theme switch. Shown as an image, it follows
`prefers-color-scheme`: Chromium and Firefox answer that from the page's color
scheme, so website images follow the theme switch too, while Safari answers
from the operating system.

## Skeleton

Copy this into a new file and run `bun run generate:diagrams`, which adds the
`<style>` block and names the marker after the file.

```svg
<svg xmlns="http://www.w3.org/2000/svg" width="600" height="132" viewBox="0 0 600 132">
  <title>Short name for the diagram</title>
  <desc>One or two sentences that say what the diagram shows.</desc>
  <defs>
    <marker id="example-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" class="arrowhead"/></marker>
  </defs>
  <rect width="600" height="132" class="canvas"/>
  <text x="16" y="24" class="colhead">Section heading</text>
  <rect x="16" y="40" width="260" height="72" rx="4" class="box"/>
  <text x="26" y="61" class="name">Box title</text>
  <text x="26" y="80" class="meta">Secondary text</text>
  <text x="26" y="98" class="mono">identifier_or_path</text>
  <path d="M276 76 H322" class="edge" marker-end="url(#example-arrow)"/>
  <rect x="324" y="40" width="260" height="72" rx="4" class="kbox"/>
  <text x="334" y="61" class="name">Key material</text>
  <text x="334" y="80" class="meta">Dashed: a key, not a lookup</text>
</svg>
```
