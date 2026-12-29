# website

The Astro marketing and documentation site at
[tearleads.com](https://tearleads.com). It shares
[`@tearleads/ui`](../ui/README.md) with the app but must not import application
implementation code.

For the Privacy Policy and Terms of Service publication status and revision
guidance, see the [legal publication review](./LEGAL_REVIEW.md).

## Deployment

The Astro website is built once per environment and served directly by
Cloudflare Workers Static Assets. It does not depend on the API, and its only
script answers requests for missing files.

| Environment | Worker | Hostname | Terraform state |
| --- | --- | --- | --- |
| Production | `tearleads-website-prod` | `tearleads.com` | `prod/website/terraform.tfstate` |
| Staging | `tearleads-website-staging` | `website-staging.tearleads.com` | `staging/website/terraform.tfstate` |

Wrangler owns asset deployments; the independent Terraform roots in
[`terraform/stacks/prod/website`](../../terraform/stacks/prod/website/) and
[`terraform/stacks/staging/website`](../../terraform/stacks/staging/website/)
own custom domains.

```sh
scripts/deploy/deployStagingWebsite.sh
scripts/deploy/deployProductionWebsite.sh
```

Each script loads its tier's `.secrets/<tier>/shared.env` and `app.env`, builds
Astro with the tier's application and billing URLs, publishes the Worker, then
applies its domain stack. A failed build or upload stops before changing the domain.
`--dry-run` builds, checks the Wrangler configuration and bundle, and plans
Terraform without uploading assets or publishing. `--skip-terraform` publishes
assets against an existing domain. Both commands select the Worker name from
the explicit Wrangler environment.

Cloudflare credentials use `TF_VAR_cloudflare_api_token` and
`TF_VAR_cloudflare_account_id`. The token needs Workers Scripts Edit, Workers
Routes Edit, and Zone Read for the target account/zone; production's also needs
Zone Settings Edit, because its stack owns the zone's Always Use HTTPS setting
(see [public hostnames](../../docs/developer/infrastructure.md#public-hostnames)).
Terraform also needs the tier's R2 state key, `TF_STATE_ACCESS_KEY_ID` and
`TF_STATE_SECRET_ACCESS_KEY` in `app.env`. No other credentials are needed for
a standalone website deployment before mail enrollment. Once Tearleads enrolls
its mail domain, production also needs the Balebase TXT setting and DNS Edit
permission. After confirming that the apex Support inbox receives mail,
set `PUBLIC_SUPPORT_EMAIL_ENABLED=true` in the tier configuration and publish
the website to display `support@tearleads.com` on the subscription help page.
The default billing-help contact and the privacy and terms contacts use
`legal@tearleads.com`. See the [customer email setup][contact-delivery].

[contact-delivery]: ../../docs/developer/infrastructure.md#website-email-delivery-to-balebase

The full
[`scripts/deploy/deployStaging.sh`](../../scripts/deploy/deployStaging.sh) and
[`scripts/deploy/deployProduction.sh`][file-1] include this website deployment.
Their
`--skip-terraform` skips every Terraform apply,
including the website domain; the Worker and its assets still deploy.

[`scripts/deploy/destroyStaging.sh`](../../scripts/deploy/destroyStaging.sh) and
[`scripts/deploy/destroyProduction.sh`][file-2]
detach the edge hostnames and remove the API and app Workers, database, R2
storage, and desktop downloads, then destroy the website domain and delete the
tier's website Worker. Deleting a Worker also needs Workers KV Storage Read. For
a staging website-only teardown use
`packages/website/scripts/destroyWebsite.sh staging`; production runs only under
[`scripts/deploy/destroyProduction.sh`][file-2]. A failed domain teardown leaves
the
Worker available. The Terraform wrapper rejects production domain destruction
before loading credentials, so the teardown applies a saved destroy plan
instead.

[`public/_headers`](public/_headers) keeps HTML and the screenshot manifest
revalidating while Astro
bundles and versioned screenshots receive immutable browser caching. Wrangler
publishes assets and their cache headers together as a deployment.
Those rules go by path, so
[`missingFileWorker.ts`](src/worker/missingFileWorker.ts) answers a request for
a missing file with a 404 that is never stored. Otherwise a browser that asked
for a new file while a deployment was still spreading could keep the 404 for a
year. The script runs only when no file matches.
Favicons also revalidate because their URLs are not versioned, so icon updates
reach returning browsers. [`public/_redirects`](public/_redirects) keeps a
moved document's published URL working, such as `/docs/limits/` after it
became `/docs/limits-hard/`.
Cloudflare's [static asset documentation](https://developers.cloudflare.com/workers/static-assets/)
describes routing and deployment caching.

The homepage's macOS, Linux, and Windows download links select the production
or staging R2 download domain using `PUBLIC_ENVIRONMENT`. Each build resolves
download discovery metadata into a matching pair of immutable installer and
SHA-256 checksum URLs. When discovery is unavailable, macOS and Linux fall back
to a pinned, verified release and Windows hides its link. Publish the matching
release from the repository root before deploying the website; see the desktop
instructions for [macOS](../app-electrobun/README.md#macos-releases),
[Linux from Docker](../app-electrobun/README.md#linux-releases-from-docker), and
[Windows](../app-electrobun/README.md#windows-releases-from-github-actions).

The download list is built in a fixed order. On load,
[`src/downloadPlatform.ts`](src/downloadPlatform.ts) moves the row for the
visitor's operating system (from Chromium's platform client hint, else the user
agent; an iPad sending a Mac user agent counts as iOS) to the top. Without
scripting, or on a platform without a row, the built order stays.

## Technical documents

`/docs/` publishes the repository documents listed in
[`src/technicalDocs.ts`](src/technicalDocs.ts)
(backup and restore, re-keying, attribution and Loro updates, security
guarantees, keying design, access plane, permissions, protocol specification,
cipher suites, storage layout, protocol models, limits, and glossary). The
Markdown under [`docs/`](../../docs/) and [`formal/`](../../formal/)
stays the source of truth: the `docs` content collection
([`src/content.config.ts`](src/content.config.ts)) reads it from the repository
root at build time, and
[`src/docLinksPlugin.ts`](src/docLinksPlugin.ts), a hast plugin on Astro's
default Sätteri processor,
rewrites each relative link to the published page when its target is listed, or
to the file on GitHub's `main` otherwise. It also gives headings GitHub's ids,
so fragments behave as on GitHub, replaces each document's h1 with an anchor
(the page header renders the listed title), and wraps tables in a scrollable
region. Code blocks render unhighlighted to suit the grayscale theme.
[`src/docsBuild.test.ts`](src/docsBuild.test.ts) builds the site and checks the
rendered links. To
publish another document, add it to `technicalDocs` and, if it lives outside
`docs/*.md` and `formal/*.md`, to the `build` and `test` inputs in
[`turbo.json`](turbo.json).
Astro caches rendered entries by source digest and would not notice a plugin or
registry change, so `freshDocsCache` drops that cache at the start of every
build. `bun run lint:doc-links` validates the links in the source Markdown; see
[documentation
links](../../docs/developer/static-analysis.md#documentation-links).

## Light and dark themes

The footer's lower-right corner holds a theme switch
([`src/components/SiteThemeSwitch.tsx`](src/components/SiteThemeSwitch.tsx)),
its own island that hydrates as the footer nears the viewport. It owns
`ThemeProvider` from `@tearleads/windowing/theme`, the provider the app uses,
with the site's two themes from [`src/siteTheme.ts`](src/siteTheme.ts), and
mounts it only after hydration. Until a visitor picks one, the site
follows the OS scheme; a pick persists in `localStorage`. An inline script in
[`src/layouts/Layout.astro`](src/layouts/Layout.astro) stamps
`<html data-theme-scheme>` before first paint, and
[`src/styles/tokens.css`](src/styles/tokens.css) selects its dark tokens on it.
Dark screenshots and the browser `theme-color` still declare
`(prefers-color-scheme: dark)`;
[`src/colorSchemeMedia.ts`](src/colorSchemeMedia.ts) rewrites those queries
for the stamped scheme. Without scripting the page stays light, though a
dark-scheme device still gets the dark screenshots.

## Search and link previews

Every page carries Open Graph and Twitter card tags and the `og-image.png`
preview that the agent-tool `website` image target renders from
[`assets/brand`](../../assets/brand/). Indexable pages also name their
`https://tearleads.com`
canonical URL and `og:url`; staging pages and drafts carry a robots tag
instead. The home page adds a schema.org graph from
[`src/structuredData.ts`](src/structuredData.ts).
[`src/seoIntegration.ts`](src/seoIntegration.ts) writes the crawler files for
the build's
`PUBLIC_ENVIRONMENT`: production gets `robots.txt` with its `Sitemap` line and
a `sitemap.xml` of every page's canonical URL; staging gets a `robots.txt`
without a sitemap, a `noindex, nofollow` robots tag on every page, and
`X-Robots-Tag: noindex, nofollow` added to the `/*` rule in the built
`_headers`. Staging never uses `Disallow`, which would hide the noindex from
crawlers.

The `/screenshots` gallery and the home page's phone carousel are
`@a2f0/agent-tool`'s `<screenshot-gallery>` and `<screenshot-carousel>`
elements, themed through the `--shots-*` properties in
[`src/styles/tokens.css`](src/styles/tokens.css). The `screenshots` section of
the root
[`agent-tool.json`](../../agent-tool.json) names their layouts, screens, labels,
and alt text. Each
screenshot route names its own screen and layout in its h1 and title, and adds
the captured themes in its description (`screenshotPageMeta` in
[`src/screenshotPages.ts`](src/screenshotPages.ts)). The gallery keeps the h1
and title in step with the
URL it rewrites as visitors move between screens. The build test fails when a
page lacks exactly one h1 or when two pages share a heading, title, or
description.

The home carousel shows every phone capture once, starting at the first, and
stops at both ends instead of wrapping around. Its previous and next buttons
page through the captures and are marked unavailable at the end they cannot
move past, while staying focusable. Its slides are also rendered into the page,
so it reads without JavaScript. Only the first phone loads eagerly, at high
priority, because it is the hero's likely largest paint. Every other capture
loads lazily, and each image declares its capture's width and height so late
images never shift the layout.

Unknown paths answer 404 with [`src/pages/404.astro`](src/pages/404.astro),
through the Worker's
`not_found_handling: "404-page"`. The host redirects `/pricing` to `/pricing/`,
so internal links use the trailing-slash form that canonical URLs name, and the
build test fails on a root-relative link that would redirect or miss a file.

## Continuity gallery

### Local website screenshots

Screenshots are captured once and shared by every clone: the gitignored
`.screenshots` at the repository root is a symlink into the local
`matrix-artifacts` store (`<store>/tearleads/screenshots`, where the store is
`MATRIX_ARTIFACTS_DIR`, else `matrix-artifacts` beside the matrix workspace or,
outside one, beside the clone), so a website build or deploy from any clone
publishes the newest capture. The pinned
`agent-tool screenshots link --apply` creates that link; once the store exists,
the website's `predev` and `prebuild` and the capture wrapper also create it in
a clone or worktree that has no `.screenshots` yet, so a fresh clone never
publishes an empty gallery. Where no store exists, as in CI, they create none.
In a linked clone `agent-tool screenshots capture --apply` (the
`capture-artifacts` skill) runs `bun run screenshots` under the store's lock
and records the capture in `.screenshots/capture.json`; a direct
`bun run screenshots` there refuses to start. A clone that is not linked keeps
a plain local `.screenshots` directory and captures directly. Builds never
capture. From the repository root of an unlinked clone, capture and then build:

```sh
bun install --frozen-lockfile
bun run screenshots
bun run build:website
bun run --cwd packages/website preview
```

`bun run screenshots` builds the SDK and SQLite prerequisites, creates an
encrypted backup from the commit-pinned `@a2f0/continuity` development
dependency, restores it through the app, and captures desktop, phone, and tablet
in light and dark themes. Phones are captured at the iPhone 13's full 390x844
screen (1170x2532 pixels), like an installed app rather than Safari's shorter
viewport, and every frame sizes from each image's recorded width and height.
Phone and tablet captures are saved as device screens,
with the display's rounded corners transparent and without the in-app test
banner; the home page frames phone captures in a device bezel. Contacts include
portraits; document details include the fictional driver's license, passport,
credit card (front and back), and birth certificate.
Family photos, tools and appliances with multiple photos and purchase receipts,
and populated weight and blood pressure charts are captured as well.
Capture assertions use Continuity's expected names, note text, document titles,
and image counts. The Family folder's shared note supplies the authorship and
History captures, with lines from four family members and a History lane for
each writer. Beside it, three records those members add to show attribution
for other structures: an insurance policy's fields, a blood pressure
tracker's readings, and a to-do list's completed items. The reading's
attribution is captured on every layout but left out of the gallery.

The capture writes `.screenshots/<layout>/<theme>/<screen>.png`, with layouts
`web`, `ipad`, and `mobile` and themes `light` and `dark`; it replaces files
inside `.screenshots` and never removes the directory itself.
`bun run build:website` (the same as `bun run --cwd packages/website build`)
stages those files into its gallery and homepage figures with
`agent-tool screenshots build website`, then writes the site to
`packages/website/dist/`. It runs locally and does not publish anything;
without captures it renders the empty gallery state. A shared capture records
`.screenshots/capture.json`; staging prints that capture's commit and fails
unless the capture is complete and was taken from a commit, or when a capture
starts during the copy. Without a record, a plain `.screenshots` directory (CI,
or an unlinked clone) stages as before, but a linked store that holds images is
refused, since their commit is unknown until a capture records them.

Use `bun run screenshots --project=web` for a desktop-only recapture; it still
seeds that project's API first. PNGs stay gitignored. Update the Continuity SHA
in the root [`package.json`](../../package.json) catalog, run
`bun install`, then rebuild the screenshots and website to adopt new canon.
The website consumes PNGs and a manifest; it does not import application code.

### Standalone specimen gallery

The [continuity repository](https://github.com/a2f0/continuity) builds and
publishes the scrollable specimen gallery at `continuity.tearleads.com` with
Wrangler. Its domain has a separate stack,
[`terraform/stacks/prod/continuity`](../../terraform/stacks/prod/continuity/),
and state key, `prod/continuity/terraform.tfstate`; website and tier deploys do
not apply it. Publish `tearleads-continuity` first, then run:

```sh
terraform/scripts/run-continuity-stack.sh plan -out=/path/to/gallery.tfplan
terraform/scripts/run-continuity-stack.sh apply /path/to/gallery.tfplan
```

Subsequent gallery asset deployments do not need Terraform. The gallery sends
`noindex` in HTML and response headers. Publish the Worker into the tearleads.com
Cloudflare account (`TF_VAR_cloudflare_account_id`). The hostname stack needs
Workers Routes Edit and Zone Read, plus production's R2 state key.

Publishing the gallery is an operator task using production credentials.
Workers Scripts Edit grants account-wide edits, including the production API,
app, and website Workers; do not copy that token into continuity's CI secrets.
Automation should use an account-owned token with Editor scoped only to the
`tearleads-continuity` Worker. See Cloudflare's
[Workers roles and scopes](https://developers.cloudflare.com/workers/authorization/workers/).

[file-1]: ../../scripts/deploy/deployProduction.sh
[file-2]: ../../scripts/deploy/destroyProduction.sh
