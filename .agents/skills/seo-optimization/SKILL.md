---
name: seo-optimization
description: Audit and improve website search metadata, canonicals, Open Graph, structured data, robots.txt, sitemaps, status codes, and staging noindex.
---

# SEO Optimization

Ensure every production page declares its metadata in static HTML before
JavaScript runs, names one canonical URL, and is discoverable via `robots.txt`
and a sitemap. Keep every non-production tier out of search indexes. Judge the
deployed live response, not templates alone.

## Scope

Read repository guidance for setup, validation, versioning, deployment, and
title policy. Honor scope: report-only stays read-only; optimization passes make
reversible fixes and ship when authorized. On repeat passes, read prior SEO docs
and decisions, then re-verify compliance against the current standard.

This skill does not by itself authorize DNS/zone/CDN changes, search console
registration, store listings, or copy rewrites. Derive titles and descriptions
from existing site/repo copy; never invent product claims, platforms, prices,
ratings, or unlaunched store links.

## Inventory hosts

List every public hostname by tier from hosting config (`wrangler.jsonc`, infra,
deploy workflows, docs), including platform defaults (`*.workers.dev`, preview
URLs), and classify each:
- **content**: marketing site, landing page, resume, docs, or standalone web
  tool landing page that should rank.
- **app**: interactive application shell (`app.*`, `demo.*`) whose marketing
  lives elsewhere.
- **internal**: admin, asset gallery, API, or embedded demo/viewer copied by
  other sites (ask if unclear).
- **non-production**: staging, preview, or any non-production tier.

Note how each tier builds, promotes, and deploys (including Worker scripts) so
tier-specific headers live in the right layer.

Probe live hosts with the repo's pinned `agent-tool seo probe` (`--page`,
`--headers`, `--links`, `--sitemap`; run `agent-tool seo probe --help` for
usage; set `SEO_PROBE_USER_AGENT` for browser-only CDN injections). Because it
matches HTML patterns rather than full DOM parsing, confirm surprises in raw
responses; status `000` means no response or a refused non-HTTP/private URL.

Check whether the default branch has undeployed merges (compare production build
bytes against live output, deploy vs. merge commits, version markers, or
read-only deploy verifiers, plus any pending DB migrations) before deploying.

## Apply the standard

Follow [references/standard.md](references/standard.md) ("Every host" plus each
discovered class):
- **Non-production**: `noindex` on every response and page, crawlable, no
  canonical or sitemap. Never noindex production (except error pages and
  explicitly excluded paths).
- **Content**: complete static `<head>`, preview image, structured data,
  `robots.txt`, sitemap, and real 404s.
- **App**: descriptive shell metadata and real `robots.txt`; canonical only when
  routes are not distinct public pages.
- **Internal**: `noindex` on HTML surfaces; API hosts only when trivial.

Read matching platform/framework references:
[Cloudflare Workers](references/cloudflare-workers.md) and
[frameworks](references/frameworks.md). Keep edits proportionate (metadata,
robots, sitemaps, status codes, light heading/`alt` fixes); record larger work
(SSR/prerendering, performance, i18n trees, DNS redirects) as recommendations.

## Validate, verify, and report

Run full documented validation and inspect built outputs for every changed tier
(static HTML `<head>`, `_headers`, `robots.txt`, sitemap, preview image). Search
tests before editing titles/descriptions, and add tests where natural for:
- metadata in static HTML without JS;
- non-production `noindex` vs. production indexable;
- every sitemap URL matching its page canonical;
- internal links returning 200 without redirect;
- real 404s on the actual hosting runtime and `noindex` on `/404`.

After deploy, re-probe every host and tier: verify production has no `noindex`,
preview images return 200 with declared size, sitemap URLs return 200 directly,
non-production sends `noindex` on HTML, assets, fallbacks, and redirects, and
note any CDN rewrite of `robots.txt`.

Report in the PR/summary: hosts with class and live results per tier, changes
made and deliberate non-changes with reasons, prioritized recommendations
(including out-of-scope DNS/zone/search-console/store-banner items), and open
product questions for the user.
