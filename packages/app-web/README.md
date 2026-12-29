# app-web

The browser deployment target. It renders the [shared app](../app/README.md)
with web adapters (Sentry diagnostics, a service worker, Stripe direct
checkout, and click tracking) and serves the client SDK's SQLite worker and
WebAssembly beside the bundle. Like every deployment target, it is not a
library: other packages must not import it.

One bundle serves two Cloudflare Workers Static Assets sites per tier: the app
(`app.tearleads.com`) and the two-pane demo (`demo.tearleads.com`), selected
at build time by `BUN_PUBLIC_APP_VARIANT`. Each site's Worker script,
[`missingAssetWorker.ts`](src/worker/missingAssetWorker.ts), runs only for a
request that matches no file: a document for a client route gets the app
shell, and anything else a non-cacheable 404. A deploy still propagating then
cannot leave `index.html` cached as a chunk, which the service worker would
serve as a white screen until the next deploy.

## The page core

The page runs a slim subset of the Rust core itself
(`@tearleads/core/pkg/page/tearleads_page_wasm_bg.wasm`, built with
`tearleads-wasm`'s `page-only` feature). Desktop and mobile renderers carry
that slim WebAssembly inline; the production web build serves it as a file of
its own, `tearleads-core-<hash>.wasm`, which is a smaller download and stays
cached until the Rust code changes. The development servers keep the full
inline copy.

- [`pageCoreAsset.ts`](scripts/pageCoreAsset.ts) writes the file, preloads it
  from `index.html`, and resolves `@tearleads/core/wasm` to
  [`webCoreTransport.ts`](src/page-core/webCoreTransport.ts). Every module that
  imports the core waits there until the file is ready.
- A failed download is tried three more times. After that the page shows an
  error with a button that reloads. A slow download says so after a second, and
  offers the button after 15 seconds. Sentry does not see this failure, because
  it starts with the app.
- The service worker stores the file for offline use. It also keeps the files
  that only the release before had, so a page opened before a deploy still finds
  its own.
- A page load asks the server first, so a deploy is picked up at once. If the
  whole page has not arrived after 3 seconds, the service worker starts the app
  from its own copy, as it does offline. The late answer is dropped and not
  stored, so files of two releases never mix. The next page load asks the server
  again.

There is no fallback to the inline copy. The database and the sync engine are
`.wasm` files too, so a network that blocks them stops the app either way.

## The engine

The database and sync engine runs in a worker. The production build writes its
three files (`engine-worker.js`, `sqlite3.wasm`, `tearleads_engine_wasm.wasm`)
into one directory named by their content, `engine/<hash>/`
([`engineAsset.ts`](scripts/engineAsset.ts)), and the page starts the worker
from there. The worker loads the other two from beside itself. So page and
engine are always of one release:

- A page that an old service worker or cache serves finds its own engine in the
  cache kept for it. A new page asks for a name that no older cache holds.
- Tabs share an engine only if they would start the same one. A tab that finds
  another release's engine waits, and asks the user to close the other Tearleads
  tabs or to reload them all. It starts its own engine when the other tab
  closes.
- If the engine's files cannot be loaded, the page says so. It never starts
  another release's engine instead. An open tab whose engine keeps failing says
  so too, and its sync status no longer reads "All changes synced".

The development servers keep the fixed names at the web root.

There are two engine files, and
[`engineFile.ts`](src/servers/engineFile.ts) picks one by itself. The demo and
`bun run dev` get the one that can fill a local database with made-up content. The
app and its browser tests get the one without those commands. A build that would
ship the wrong one stops. If the file for development is missing, build both with
`bun run --cwd packages/core build:engine-wasm`.

## Local development

From the repository root, with the API running:

```sh
bun run --filter=@tearleads/api dev   # API at http://127.0.0.1:3001
bun run --filter=app-web dev          # web app at http://localhost:3000
```

`dev` rebuilds the client SDK first and serves with hot reload. Renderer
settings are build-time defines such as `BUN_PUBLIC_API_BASE_URL` and
`BUN_PUBLIC_WS_URL`.

## Build and deploy

```sh
bun run --cwd packages/app-web build
packages/app-web/scripts/deployAppWeb.sh staging   # or prod
```

`build` writes `dist/`, its static assets, brand images, tier metadata,
`/boot-recovery.js`, and the service worker.
[`deployAppWeb.sh`](scripts/deployAppWeb.sh) builds the app and demo variants
for the tier and publishes `tearleads-app-<tier>` and `tearleads-demo-<tier>`;
the tier's edge Terraform stack attaches the hostnames.

To prevent asset version skew during rollouts, `deployAppWeb.sh` uses a
two-step publish with full hashed-asset retention:

1. **Retain live assets**: Before publishing, it fetches the live release's
   `sw.js` and `/` into a temporary directory, checks that live HTML and
   `PRECACHE_URLS` name the same entry chunk, and downloads every live
   versioned asset (`chunk-*.{js,css}`, `bundled-icons-*.json`,
   `tearleads-core-*.wasm`, `engine/*/*`, and `pdfjs/*`) not already in the new
   build, rejecting empty, non-WASM, or HTML-spoofed responses.
2. **Pre-warm (Step 1)**: When the live snapshot is consistent, every URL in
   live `PRECACHE_URLS` (including fixed-name assets) is present in the staged
   directory, and the new build introduces a new hashed asset, it publishes the
   new and retained live hashed assets under the live `index.html` and `sw.js`,
   polls the new entry chunk until HTTP `200`, and waits a settle period
   (`APP_WEB_SETTLE_SECONDS`, default 5s). If polling times out, it exits
   non-zero before Step 2 so the live release stays intact. Fresh tiers,
   inconsistent live snapshots, or incomplete retention warn and fall back to
   Step 2.
3. **Flip (Step 2)**: It restores the new `index.html` and `sw.js` beside the
   retained live hashed assets, publishes both variants, and purges the
   Cloudflare cache for the tier's hostnames.

As a client-side safety net, [`injectBootRecovery.ts`](scripts/injectBootRecovery.ts)
emits `/boot-recovery.js` (`Cache-Control: no-cache`, precached by `sw.js`) and
links it with `<script defer src="/boot-recovery.js"></script>`. If the entry
module fails to execute (so [`processEnvShim.ts`](src/processEnvShim.ts) never
sets `__tearleadsEntryLoaded`), `/boot-recovery.js` waits 2 seconds and reloads
once via `sessionStorage`; on a second failure or restricted storage, it renders
an inline-styled `role="alert"` fallback with a **Try again** button instead of
looping.

Both [`wrangler.app.jsonc`](wrangler.app.jsonc) and
[`wrangler.demo.jsonc`](wrangler.demo.jsonc) enable Workers Observability logs
with `invocation_logs: false` (so raw request URLs—such as Stripe 3-D Secure
return query parameters—are never logged), and
[`missingAssetWorker.ts`](src/worker/missingAssetWorker.ts) logs one non-PII
JSON warning per missing-asset 404 (query string stripped and non-asset paths
redacted to `"other"`). Alert on deploy skew in Cloudflare Workers Observability
with:

```text
event = "missing_asset" AND status = 404 AND pathname STARTS_WITH "/chunk-"
```

To roll back, deploy an earlier commit.
The full tier deployments
([`scripts/deploy/deployStaging.sh`](../../scripts/deploy/deployStaging.sh),
[`scripts/deploy/deployProduction.sh`][file-1]) include it, after preparing
the workspace with
[`scripts/lib/prepareWorkspace.sh`](../../scripts/lib/prepareWorkspace.sh);
run that first when deploying app-web alone from a freshly pulled checkout,
since the build loads the gitignored `@tearleads/core` WASM bundle. See the
[infrastructure guide](../../docs/developer/infrastructure.md#public-hostnames)
for hostnames and indexing, and [click
tracking](../../docs/developer/operations/click-tracking.md) and the [Stripe
checkout client](../../docs/developer/billing/stripe-checkout-client.md) for the
web-only integrations.

## Tests

```sh
bun run --cwd packages/app-web test   # build and deploy script tests
bun run --cwd packages/app-web playwright install --with-deps chromium firefox webkit
bun run --cwd packages/app-web e2e    # Playwright against a local server
```

The end-to-end suite serves the app on port 3100 (`APP_WEB_PORT`). Shared
screenshots are captured from [`screenshots/`](screenshots/) by the repository's
screenshot
workflow (see the [script index](../../scripts/README.md#screenshot-seed-and-capture)),
not per deploy. Deterministic marketing video captures live under
[`videos/`](videos/) and write into the shared `.videos` store via
`bun run agent-tool videos capture --apply` (auto-assembling MP4s and posters,
with standalone `bun run videos:assemble`; see the
[marketing video guide](../../docs/marketing/README.md)).

[file-1]: ../../scripts/deploy/deployProduction.sh
