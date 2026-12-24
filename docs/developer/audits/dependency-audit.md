# Dependency audit policy and triage

## Routine

With the repository's pinned Bun version, run `bun audit --json` after
[dependency updates](../../dependency-upgrades.md), before a release, and during
monthly maintenance. Keep the output with the review; classify each finding with
`bun pm why <package>` and the actual consumer code. Run the full audit so
build, deploy, and test tools stay visible: a development dependency can still
process hostile input or run with deployment credentials.

For the Ruby graph, install the audit tool with `gem install bundler-audit`,
then run `bundle-audit check --update` from
[`packages/app-capacitor`](../../../packages/app-capacitor/) against its
[`Gemfile.lock`](../../../packages/app-capacitor/Gemfile.lock). Keep those results
with the review too.

Prioritize reachable production findings and high/critical findings in every
environment. Fix or mitigate those before release; any exception needs a named
owner, advisory/version, input and call-path evidence, review date, and removal
condition. Unknown reachability is unfinished triage. Lower-severity findings
also need classification, not silent suppression.

Prefer targeted updates within existing dependency ranges. If an upstream tool
pins a vulnerable transitive version, use a narrowly scoped compatible override
with a removal condition and validate that consumer. Do not force major
upgrades solely to clear an unused vulnerable API from the audit output.

The audit is a manual review step, not a CI or branch-protection gate.
`bun audit` reports the documented exceptions and exits nonzero; compare that
output with this record rather than ignoring it.

## Current record

This document lists the active overrides and exceptions; reconcile it on each
upgrade and remove resolved entries. Advisory counts and clean-audit claims
belong in the upgrade PR, since they describe one lockfile and advisory
snapshot. The `braces@3.0.3` exception was removed because
[GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm) was
withdrawn on October 23, 2026; its presence in the lockfile does not reactivate
that advisory. Re-triage if upstream publishes a replacement advisory.

The parent/version-scoped overrides require Bun lockfile format 3. Keep
developer and CI Bun versions aligned with [`.mise.toml`](../../../.mise.toml);
see [Bun's override
semantics](https://bun.com/docs/pm/overrides#nested-overrides).

## Temporary overrides

Owner: repository maintainers. Review by **2027-01-31**, or when upgrading the
named parent, whichever comes first. Remove each override once the parent
resolves a patched version itself and a fresh audit confirms it.
`bun run test:static-analysis` fails if an exact parent version named by an
override disappears or another version of that parent enters
[`bun.lock`](../../../bun.lock), requiring its removal or a reviewed update. This
checks configuration drift; a fresh audit still determines safety. Nested
objects preserve npm consumer compatibility as well as Bun resolution. When
changing an override, validate the exact parent selectors with fresh resolutions
as well as the existing lockfile.

| Parent/version | Override | Advisory rationale and validation |
| --- | --- | --- |
| `miniflare@5.20260811.1-alpha` | `sharp: 0.35.5` | Fixes [librsvg memory corruption](https://github.com/advisories/GHSA-wq5f-xc86-pv6w). Check Wrangler-resolved Sharp's librsvg against the advisory, then exercise native SVG resize and the local Miniflare IMAGES binding with decoded pixel assertions. |
| `miniflare@5.20260811.1-alpha` | `undici: 7.30.1` | Replaces Miniflare's pinned 7.29.0 for [unbounded decompression](https://github.com/nodejs/undici/security/advisories/GHSA-3xpg-4rpp-hhhm), [WebSocket subprotocol denial of service](https://github.com/nodejs/undici/security/advisories/GHSA-rfgv-xxqx-mfg5), [excessive content-encoding crashes](https://github.com/nodejs/undici/security/advisories/GHSA-xjj6-f33q-929c), [EventSource memory exhaustion](https://github.com/nodejs/undici/security/advisories/GHSA-4qv8-2p9j-2685), and [integrity-token bypass](https://github.com/nodejs/undici/security/advisories/GHSA-f72v-6w45-q472); exercise local Miniflare requests and both Wrangler environment bundles against the retained HTTP API when changing this override. |

The Wrangler CLI stays at 4.123.0: authenticated account and binding discovery
is not a full state-owned preview of every staging and production resource.
Revisit when complete authenticated previews establish resource safety. Local
Miniflare checks and bundle dry runs do not establish live binding, route,
migration, or secret-sync safety.

## Stripe client and server compatibility

Stripe.js 10 (`@stripe/stripe-js` 10.5.1 is locked) loads the Endive API
version; see its
[10.0 release notes](https://github.com/stripe/stripe-js/releases/tag/v10.0.0).
The [checkout](../billing/stripe-checkout-client.md) does not use the Payment Request
Button or the Elements `paymentMethodTypes` option, both removed in 10.0; it
restricts the form to cards with `allowedPaymentMethodTypes`.
[`packages/app-web/src/webDirectCheckout.ts`](../../../packages/app-web/src/webDirectCheckout.ts)
uses the pure loader, a Payment Element in deferred subscription mode,
`elements.update` to re-price it when the buyer switches plans,
`elements.submit()`, and `confirmPayment` with the client secret of the
subscription the server starts at Pay; it does not use Elements with Checkout
Sessions. Email
collection is disabled only when the checkout supplies that email in
confirmation's `payment_method_data.billing_details`, which the checkout test
covers. Review the [Endive changes](https://docs.stripe.com/changelog/endive)
against that flow when changing its integration. When upgrading, compile the
checkout and keep its injected-loader tests for application lifecycle and error
handling; they do not exercise Stripe's remote SDK. Live payment validation is
unavailable without a test account.

The server pins REST API version 2024-06-20 (`STRIPE_API_VERSION` in
[`packages/api/src/billing/stripeHttp.ts`](../../../packages/api/src/billing/stripeHttp.ts)).
Stripe.js uses its own release's API version; Stripe's [versioning
guidance](https://docs.stripe.com/sdks/stripejs-versioning) permits gradual
server upgrades. A server API migration needs separate webhook, invoice, and
subscription validation before changing that contract.

## Remaining exceptions

Owner: repository maintainers. Review by **2027-01-31**, or immediately if the
consumer/version or usage changes. These exceptions cover only the observed
call paths and advisories. Do not accept external input through these paths
without re-triage.

- **`esbuild@0.18.20`, moderate,
  [GHSA-67mh-4wv8-2f99](https://github.com/advisories/GHSA-67mh-4wv8-2f99).**
  Path: development `drizzle-kit@0.31.11` → `@esbuild-kit/esm-loader@2.6.5` →
  `@esbuild-kit/core-utils@3.3.2`. The installed loader calls `transform`, not
  the vulnerable HTTP `serve` API. Keep its `~0.18.20` constraint; remove this
  exception when Drizzle replaces the loader or resolves esbuild >=0.25.0.
- **`tar@7.5.24`, high and moderate, fixed in 8.0.2.** Path:
  `@capacitor/cli@8.6.0`, whose `^7.5.3` range excludes tar 8. The CLI extracts
  only the project templates packed inside its own `@capacitor` packages, during
  `cap add`, `cap init`, and the Swift Package Manager migration. Do not use it
  to unpack any other archive. Remove with Capacitor 9, whose CLI requires tar 8.
  The 22 advisories are
  [GHSA-25mm-r35j-6hgm](https://github.com/advisories/GHSA-25mm-r35j-6hgm),
  [GHSA-343g-5v7x-x325](https://github.com/advisories/GHSA-343g-5v7x-x325),
  [GHSA-3wwj-8j6r-q339](https://github.com/advisories/GHSA-3wwj-8j6r-q339),
  [GHSA-4pf9-5fpx-xmr6](https://github.com/advisories/GHSA-4pf9-5fpx-xmr6),
  [GHSA-5qxq-cgm8-6j7r](https://github.com/advisories/GHSA-5qxq-cgm8-6j7r),
  [GHSA-6wwr-g865-f46r](https://github.com/advisories/GHSA-6wwr-g865-f46r),
  [GHSA-72fp-85cc-g945](https://github.com/advisories/GHSA-72fp-85cc-g945),
  [GHSA-7c32-79xj-j3jp](https://github.com/advisories/GHSA-7c32-79xj-j3jp),
  [GHSA-9239-v992-p74f](https://github.com/advisories/GHSA-9239-v992-p74f),
  [GHSA-98v3-7xjr-fg83](https://github.com/advisories/GHSA-98v3-7xjr-fg83),
  [GHSA-9hmx-4f52-v64x](https://github.com/advisories/GHSA-9hmx-4f52-v64x),
  [GHSA-ffhw-4r4q-5cwv](https://github.com/advisories/GHSA-ffhw-4r4q-5cwv),
  [GHSA-gvrf-jx37-rjv5](https://github.com/advisories/GHSA-gvrf-jx37-rjv5),
  [GHSA-hqgx-p3r3-2cfg](https://github.com/advisories/GHSA-hqgx-p3r3-2cfg),
  [GHSA-jmj2-9c5q-vw73](https://github.com/advisories/GHSA-jmj2-9c5q-vw73),
  [GHSA-mhqm-9wj8-w7r4](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4),
  [GHSA-mpg7-vg3p-wc3m](https://github.com/advisories/GHSA-mpg7-vg3p-wc3m),
  [GHSA-p96f-8xj2-g85p](https://github.com/advisories/GHSA-p96f-8xj2-g85p),
  [GHSA-qv2w-fc3h-pm27](https://github.com/advisories/GHSA-qv2w-fc3h-pm27),
  [GHSA-rgjp-p5j7-w36x](https://github.com/advisories/GHSA-rgjp-p5j7-w36x),
  [GHSA-wpwg-r92p-fjjh](https://github.com/advisories/GHSA-wpwg-r92p-fjjh), and
  [GHSA-xm6h-2993-3ch9](https://github.com/advisories/GHSA-xm6h-2993-3ch9).
- **`glob@13.0.7`, moderate,
  [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c).**
  Path: `@capacitor/cli@8.6.0` → `rimraf@6.1.3`. The CLI calls
  `rimraf.sync` with repository-derived paths and without a glob option, so
  rimraf never calls glob. Its range allows `rimraf@6.1.6`, which moves to
  glob 15, but that release adds a dependency, so
  `agent-tool bun update --resolved` refuses it; take it with the Capacitor
  upgrade. Re-triage before adding glob options.
- **`minimatch@5.1.9` and `10.2.6`, moderate,
  [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) and
  [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4).**
  Paths: `openapi-typescript@7.13.0` → `@redocly/openapi-core@1.34.20`, and
  Capacitor's rimraf/glob chain above. Redocly's `matchUrl` receives
  repository-owned OpenAPI configuration patterns, not application requests;
  Capacitor does not enable rimraf's glob branch. Neither calls
  `minimatch.escape`. Do not accept untrusted patterns through either path.
  Remove when the owners support minimatch >=11.0.8; keep their current major
  API constraints until then.
- **`ws@8.21.0` and `8.22.0`, high,
  [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr),
  fixed in 8.23.0.** Paths: `wrangler@4.123.0` →
  `miniflare@5.20260811.1-alpha`, which pins 8.21.0, and the test DOM
  `happy-dom@21.0.4`, which has 8.22.0. Only local development and tests run
  them; deployed Workers and the published packages contain neither. A peer has
  to flood the socket with pings, and here the peers are this machine's own
  browser, tests, and Workers runtime. Do not expose a Miniflare port to another
  machine. There is no override: it would need testing against every Miniflare
  update to cover a local risk. Remove the first path when Miniflare pins 8.23.0
  or later. The second is inside happy-dom's `^8.21.0` range, but Bun resolves a
  refresh to Miniflare's 8.21.0, so it goes at the same time.
- **`domutils@3.2.2`, high and moderate, fixed after 4.0.2, and
  `css-what@7.0.0`, moderate, fixed in 8.1.0.**
  Path: `astro@7.5.3` → `svgo@4.1.0` → `css-select@6.0.0`; SVGO also uses
  css-what directly. Astro loads SVGO only when `svgoOptimizer` is configured,
  and the [website config](../../../packages/website/astro.config.ts) does not use
  it. Re-triage before turning it on. Remove when SVGO resolves css-what 8.1.0
  or later and a domutils release after 4.0.2.
  The domutils advisories are
  [GHSA-42h4-gpjh-8xhf](https://github.com/advisories/GHSA-42h4-gpjh-8xhf),
  [GHSA-5pwf-qwq7-cwxj](https://github.com/advisories/GHSA-5pwf-qwq7-cwxj),
  [GHSA-67qx-9g9r-35qr](https://github.com/advisories/GHSA-67qx-9g9r-35qr),
  [GHSA-f3vc-4w2g-4762](https://github.com/advisories/GHSA-f3vc-4w2g-4762),
  [GHSA-pvqx-4ghw-x6gp](https://github.com/advisories/GHSA-pvqx-4ghw-x6gp), and
  [GHSA-qx47-vpjg-465w](https://github.com/advisories/GHSA-qx47-vpjg-465w).
  The css-what advisories are
  [GHSA-2xp8-p559-r942](https://github.com/advisories/GHSA-2xp8-p559-r942),
  [GHSA-4x64-245j-54h4](https://github.com/advisories/GHSA-4x64-245j-54h4), and
  [GHSA-9j36-46c5-8qff](https://github.com/advisories/GHSA-9j36-46c5-8qff).
- **`katex@0.16.47`, low,
  [GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7).**
  Path: `markdownlint@0.42.2` → `micromark-extension-math@3.1.0`. Lint reads
  repository Markdown; application rendering does not import this dependency.
  The advisory requires existing prototype pollution. Keep the owner's 0.16
  API constraint; remove when it supports KaTeX >=0.18.2 or drops the renderer.

Reproduce paths with `bun pm why <package>` and inspect the resolved packages
in `node_modules/.bun/`. Audit coverage is the locked npm and Ruby graphs;
platform native binaries additionally rely on their official advisories and
release notes, not on a claim that Bun audits every bundled system library.
