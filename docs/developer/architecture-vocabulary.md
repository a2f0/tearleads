# Architecture vocabulary

Review and PR descriptions name boundaries along several distinct axes. Do not
conflate them. [Subsystems](../subsystems.md) are the registered proper nouns;
[`dependency-cruiser.config.ts`](../../dependency-cruiser.config.ts) enforces
import direction across lanes, layers, and planes.

## Boundary vocabulary axes

- **Lane** — a package (`packages/<name>/src`); the coarsest ownership boundary.
- **Layer** — an intra-package directional tier, written caller → callee (api
  `routes -> services -> workflows -> access`; client-sdk `client -> sync ->
  stores -> workflows -> data`; app `presentation -> stores / providers`).
  Cross-package imports (such as `app -> app-domain -> client-sdk -> core`)
  cross **lanes**, not layers.
- **Plane** — the api access read/write/shared split; a domain model, not a tree
  layout (see [API architecture](../api-architecture.md)).
- **Facade** — a package's stable public seam (api
  [`services/`](../../packages/api/src/services/), SDK
  [`workflows/`](../../packages/client-sdk/src/workflows/), the `*.ts` files in
  [`packages/api/src/access/read/`](../../packages/api/src/access/read/) and
  [`packages/api/src/access/write/`](../../packages/api/src/access/write/)).
- **Subsystem** — a vertical (or platform) slice's proper noun, layered
  descriptively over the above.

## Overloaded nouns

The same word names a different layer per package. Read these layer nouns by
their package:

- **workflow** — api: the internal transaction-orchestration layer **below**
  services (not exported outside the API). client-sdk: the public
  domain-operations facade **above** `data/` and **below** `stores/`, `sync/`,
  and `client/` (also exported as standalone workflow functions). Both sit one
  tier above persistence, with opposite visibility roles.
- **store** — app: a React/UI state container. client-sdk: a headless,
  React-free state machine. api `access`: a low-level persistence sink.
- **runtime** — api
  [`ApiServiceRuntime`](../../packages/api/src/services/runtime.ts): an
  infrastructure-injection dependency object. client-sdk: live client state +
  the workflow context value. app
  [`AppRuntimeProvider`](../../packages/app/src/providers/AppRuntimeProvider.tsx):
  the React provider aggregate.
