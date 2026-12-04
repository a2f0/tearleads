# RevenueCat Native Stores

How the App Store and Play Store lane differs from the web lane described in
[revenuecat-billing.md](./revenuecat-billing.md). Web sells through
[direct Stripe checkout](./stripe-checkout-client.md) and keeps RevenueCat only
for entitlement mirroring; the native shells have no direct-checkout capability,
so they keep RevenueCat's provider-hosted store sheet. Native purchases can fund
only the buyer's
[personal organization](../../glossary/principals.md#organization); the mobile
billing panel directs custom-organization admins to web checkout.

## The client adapter

The billing panel expresses the split through injected capabilities rather than
a per-platform branch: web supplies `createDirectCheckout` and hides the
RevenueCat subscribe list; Capacitor supplies only `createPurchases` and keeps
it for personal organizations. An active native subscription shows the list as
a plan switcher, while an active Stripe subscription never offers a second
native purchase. The effective product is labeled **Current plan**;
higher-capacity products are **Upgrade**, lower-capacity products are
**Downgrade**, and a store-announced destination remains **Updating** or
**Scheduled** until the effective lifecycle event arrives.

[`capacitorPurchases.ts`](../../../packages/app-capacitor/src/billing/capacitorPurchases.ts)
adapts `@revenuecat/purchases-capacitor` to the shared
[`RevenueCatBackend`](../../../packages/client-sdk/src/client/billing/purchases.ts).
Native-specific behavior:

- **The bridge is untyped at runtime.** A `CustomerInfo` or package can arrive
  partial or nullish, so every field read is guarded; a bad payload reads as
  "no entitlement", never a crash.
- **Native purchases use a bounded first-party bridge.** Before invoking the
  store sheet, the client checks
  `GET /organizations/:id/billing/native-purchase-eligibility` and passes the
  signed-in Tearleads user id as `expectedAppUserId` through the SDK into the
  native plugin; any mismatch against RevenueCat's active App User ID fails
  closed. The Android and iOS `RevenueCatPurchasePlugin` implementations cache
  prepared packages under monotonic prepare-generation counters and buy that
  exact package without another offerings lookup (Android also refreshes its
  customer-info cache before looking up an active product for plan changes). No
  fallback exists: `bridge-invalid` tells the buyer to retry or restart.
  `UNIMPLEMENTED` becomes `bridge-unregistered`: this app build lacks the plugin
  and must be updated. Both preserve active entitlements, RevenueCat codes, and
  cancellation; iOS also preserves StoreKit domain/code. Other operations use
  the official plugin. The System Monitor excludes receipt, account, and
  free-form text.
- **Logout and device reset stay non-blocking.** Logout resets purchases after
  local state is wiped without blocking sign-out; device-cache resets bound the
  RevenueCat reset call on the cached Capacitor singleton so a stalled native
  bridge cannot hang cleanup. Provider management URLs are validated as `https`
  before opening.
- **A dismissed store sheet is a cancellation, not a failure.** The bridge
  serializes RevenueCat's `PurchasesError` into a plain object, so `instanceof`
  cannot match it as on web. The adapter matches
  `code === PURCHASE_CANCELLED_ERROR` and rethrows the shared
  [`PurchaseCancelledError`](../../../packages/client-sdk/src/client/billing/purchaseErrors.ts),
  the only rejection
  [`useSubscribeAction`](../../../packages/app/src/mini-apps/org-manager/billing/useSubscribeAction.ts)
  treats as a no-op. Without it, backing out of the sheet surfaces "Failed to
  subscribe".
- **`abortSignal` is honored before the native purchase call, and only before
  it.** A presented StoreKit or Play sheet has no programmatic dismissal, so the
  abort is checked on entry and after both the adapter and native package
  lookups. Those lookups remain inside the preparation deadline; only the
  buyer-controlled store sheet is unbounded. The adapter synchronously reports
  that presentation boundary immediately before calling the native bridge, so
  app navigation can cancel preparation without abandoning an already-presented
  purchase. The abort takes precedence over an unknown package so an abandoned
  flow's outcome stays a pre-sheet abort.
- **Configure binds the known buyer.** `Purchases.configure` receives the
  `appUserID` when the sdk has one; configuring anonymously and aliasing on the
  next `logIn` leaves a stray anonymous customer per fresh install.
- **Org binding rides the subscriber attribute.** A native store purchase
  carries no transaction metadata, so `orgId` is set as a customer-level
  subscriber attribute immediately before the purchase and the
  [webhook](./revenuecat-billing.md#revenuecat-webhook-server) resolves against
  it. The attribute is **mutable** — a later purchase for another org overwrites
  it — so it cannot attribute a purchase that completes after another has
  started. The server therefore accepts the grant only when the attributed
  organization is still the buyer's personal organization.

The key is selected by `Capacitor.getPlatform()`, and the Capacitor web preview
(`cap run` in a browser) always gets the unavailable stub: it has no store
bridge, regardless of which keys are inlined.

## Fastest path: RevenueCat Test Store

Prove the app-side flow with the Test Store before waiting on App Store Connect
or Play Console. The `default` offering should contain `solo`, `team_5`,
and `team_10` packages backed by matching Test Store products and attached to
the `sync` entitlement. The pinned `@revenuecat/purchases-capacitor` satisfies
RevenueCat's minimum Test Store-compatible Capacitor SDK (11.2.6). RevenueCat
reports these webhook events with `store: "TEST_STORE"` and
`environment: "SANDBOX"`; the server treats them as native purchases, including
the personal-organization restriction, and staging must
[opt into sandbox events](#sandbox-events).

Pass the public Test Store key as a one-build override. The run scripts keep an
already-exported value, so the platform keys in `.secrets` stay untouched:

```sh
VITE_REVENUECAT_IOS_API_KEY=test_... ./scripts/dev/runIos.sh
VITE_REVENUECAT_ANDROID_API_KEY=test_... ./scripts/dev/runAndroid.sh
```

For an end-to-end staging test, point the mobile bundle at the staging API
instead of the local default:

```sh
VITE_API_BASE_URL=https://api-staging.tearleads.com \
VITE_REVENUECAT_IOS_API_KEY=test_... \
./scripts/dev/runIos.sh
```

Then sign in, open Organization Manager → Billing as an [organization
admin](../../glossary/principals.md#organization-admins-group), and verify:

1. Solo ($5), Team up to 5 ($10), and Team up to 10 ($20) load from the current
   offering.
2. Subscribe opens the RevenueCat Test Store sheet; cancelling returns without
   a failure message.
3. Completing the purchase activates the `sync` entitlement for the signed-in
   app user in RevenueCat.
4. The RevenueCat customer has the selected organization's `orgId` subscriber
   attribute.
5. With sandbox events enabled on staging, the webhook updates the organization
   billing snapshot and the activation-pending state clears.
6. Restore Purchases completes and the entitlement remains active.

Repeat step 1 from a custom organization and verify that no store options load
and the panel says to subscribe on the web.

This proves the Capacitor bridge, shared billing UI, identity, org attribution,
webhook, and entitlement mapping. It does not exercise StoreKit or Google Play
Billing. Never submit a build containing a `test_...` key; RevenueCat requires a
platform-specific public key in store builds.

## Dedicated staging store apps

The native staging apps use `com.tearleads.staging.app` on both platforms so
they can coexist with production and keep sandbox store history isolated. The
Android `staging` build variant and the iOS `App-Staging` / `Release-Staging`
pair are selected by `NATIVE_RELEASE_TIER=staging`; the staging release wrappers
set this automatically:

```sh
./scripts/release/buildAndroidStagingRelease.sh
./scripts/release/buildIosStagingRelease.sh
./scripts/release/uploadAndroidStagingRelease.sh
./scripts/release/uploadIosStagingRelease.sh
```

The production `App` scheme and staging `App-Staging` scheme are both committed
as shared Xcode schemes because Fastlane archives them non-interactively.
Android staging inherits the release build type and deliberately uses the same
upload keystore as production; package IDs and separate store records isolate
the apps, not their signing key.

Complete this one-time store setup; release lanes do not write signing or store
records:

Use `sync_solo_monthly_staging`, `sync_team_5_monthly_staging`, and
`sync_team_10_monthly_staging` for both staging stores. Keep the same RevenueCat
package identifiers and attach each staging app's product to its matching
package. Only current product identifiers are accepted; provision matching
store and RevenueCat records before enabling billing.

1. Register `com.tearleads.staging.app` in Apple Developer and create its App
   Store Connect app record with the In-App Purchase capability.
2. Create the App Store distribution profile for `com.tearleads.staging.app` in
   match with `bun run --cwd packages/app-capacitor ios:profiles:staging`.
   Release builds and `ios:fetch-profiles:staging` only install it read-only
   and cannot generate a missing profile.
3. Create the `com.tearleads.staging.app` Play app, grant the identity from
   `.secrets/staging/google-play-service-account-admin.json` access, and create
   an internal testing track.
4. Create matching RevenueCat apps. Upload
   `.secrets/prod/google-play-service-account-revenue-cat.json` to the Google
   app, connect the Apple credentials, then add the public SDK keys below.

Query both staging stores without building with
`bun run --cwd packages/app-capacitor store:build-numbers:staging`.

Create separate RevenueCat Apple and Google apps with that platform identifier,
then set their public keys in `.secrets/staging/app.env` as
`VITE_REVENUECAT_IOS_API_KEY` and `VITE_REVENUECAT_ANDROID_API_KEY`. Fastlane
imports only store credentials and native RevenueCat client settings from the
server-oriented `app.env`. Explicit caller overrides win when they differ from
the production platform key. If staging has no platform key, or resolves to the
production key, it fails the release guard before the store build begins. The
key in production's `shared.env` is the default comparison baseline. Env-only CI
and key-rotation workflows may instead export the independent
`NATIVE_RELEASE_PRODUCTION_VITE_REVENUECAT_IOS_API_KEY` or
`NATIVE_RELEASE_PRODUCTION_VITE_REVENUECAT_ANDROID_API_KEY` baseline. Without
either default or an explicit baseline, staging
[fails closed](../../glossary/access.md#fail-closed). Staging may override the shared
`VITE_REVENUECAT_SYNC_ENTITLEMENT` when its project uses a different entitlement
identifier. Production releases likewise reject the resolved platform key unless
it exactly matches its independent production baseline. The allowlist controls
dotenv imports only; callers remain responsible for variables they export
explicitly. A shared `VITE_*` setting that staging must inherit belongs in
`NATIVE_SHARED_VITE_ENV_NAMES`; any other is stripped from staging dotenv
imports.

The staging tier must also have `REVENUECAT_ALLOW_SANDBOX_EVENTS=true` in
staging's `app.env` when its API Worker deploys. This controls webhook
application only; it is separate from the public SDK keys bundled into the
native clients.

The wrappers set their public API default before Fastlane loads dotenv files.
Export `VITE_API_BASE_URL` explicitly when overriding the default; the release
guard requires the exact selected-tier API host and permits WebSocket hosts only
on the selected tier's domain. Fastlane repeats these checks after dotenv is
resolved, so dotenv values cannot bypass them. Keep API overrides out of
staging's `app.env`.

## Apple sandbox / TestFlight

Before testing the real Apple purchase sheet:

1. In App Store Connect, create one subscription group under the app being
   tested (`com.tearleads.app` for production or `com.tearleads.staging.app`
   for staging). Create `sync_solo_monthly`, `sync_team_5_monthly`, and
   `sync_team_10_monthly` for production, or their `_staging` variants for
   staging, at $5, $10, and $20 USD per month. Rank Team 10 at level 1, Team 5
   at level 2, and Solo at level 3 so upgrades take effect immediately and
   downgrades at renewal. Finish their localization, price, and review
   metadata.
   StoreKit owns the mid-cycle economics: it immediately moves to a higher
   service level and prorates the old subscription, while a move to a lower
   service level stays on the paid tier until renewal. No iOS-specific
   replacement-mode argument is needed in the purchase call.
2. Connect that Apple app to RevenueCat, including its In-App Purchase key, and
   import the products. Attach them to the `solo`, `team_5`, and `team_10`
   packages in the current `default` offering and to the `sync` entitlement.
3. Keep `VITE_REVENUECAT_IOS_API_KEY` set to that Apple app's public `appl_...`
   key. The Xcode project records the In-App Purchase capability and Swift 5;
   StoreKit does not use a code-signing entitlement for in-app purchases, so App
   Store Connect and RevenueCat configuration remain authoritative. The project
   also pins `purchases-ios-spm` to the exact version resolved by
   `@revenuecat/purchases-capacitor`; update that pin and regenerate
   [`Package.resolved`](../../../packages/app-capacitor/ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved)
   in lockstep whenever the Capacitor dependency changes.
4. Create an App Store Connect sandbox tester. To use Apple's sandbox controls,
   enable Developer Mode under **Settings > Privacy & Security > Developer
   Mode**, restart the device, and use the **Sandbox Apple Account** control
   that then appears under **Settings > Developer**.
5. For TestFlight, first use a regular Apple Account to download the beta. For
   a controlled sandbox test, sign that account out under **Settings > Apple
   Account > Media & Purchases**, then sign the sandbox tester in under
   **Settings > Developer > Sandbox Apple Account**. Do not enter a sandbox
   tester under Media & Purchases: it is not an iTunes or App Store download
   account. Leave Media & Purchases signed out while using the sandbox tester;
   signing the regular account back in makes later purchases use that account
   instead. If sandbox controls are unnecessary, the regular account may stay
   signed in: TestFlight purchases still run in the sandbox and do not charge
   it. See Apple's [sandbox testing
   guide](https://developer.apple.com/documentation/storekit/testing-in-app-purchases-with-sandbox).
6. After purchasing, tap **Manage subscription**. iOS presents StoreKit's
   in-app subscription-management sheet for the account StoreKit is currently
   using; dismissing it refreshes the billing snapshot.
7. Repeat the cancel/restore checks above and confirm the transaction appears
   with sandbox data enabled in RevenueCat.

An Xcode StoreKit configuration file is useful for local StoreKit behavior, but
its product must still exist in RevenueCat and its certificate must be uploaded
to the RevenueCat Apple app. A physical device or TestFlight remains the final
check for the real store integration.

## Google Play sandbox

Before testing the real Google Play purchase sheet:

1. In Play Console, create and activate `sync_solo_monthly`,
   `sync_team_5_monthly`, and `sync_team_10_monthly`, each with a `monthly`
   auto-renewing base plan for application ID `com.tearleads.app`.
2. Connect it to RevenueCat with
   `.secrets/prod/google-play-service-account-revenue-cat.json`; import and
   attach the products to their packages and the `sync` entitlement.
3. Keep `VITE_REVENUECAT_ANDROID_API_KEY` set to that Google app's public
   `goog_...` key. The activity uses `singleTop`, so returning from a banking or
   verification app does not cancel the purchase flow.
4. Upload a signed bundle to a Play testing track, make it available in the
   tester's country, add the account as both a track tester and a license tester,
   and open the track opt-in URL with that account.
5. Test on a device signed into only that licensed tester account (or a Play
   Services emulator), then confirm purchase/cancel/restore and RevenueCat's
   sandbox transaction.

The Capacitor adapter passes the currently active Play product when changing
tier. Upgrades use `CHARGE_PRORATED_PRICE` and take effect immediately;
downgrades use `DEFERRED` and take effect at renewal. Keep Google real-time
developer notifications connected to RevenueCat because deferred changes rely
on the subsequent store lifecycle events.

RevenueCat's `PRODUCT_CHANGE` webhook is informational for both native stores.
The API records a validated destination as pending but does not change paid
capacity. Immediate Play changes omit that destination; their accompanying
`INITIAL_PURCHASE` applies the new tier. Apple changes and deferred Play changes
become effective through `RENEWAL`; only effective events change capacity. The
client polls after the store sheet until the change is scheduled or effective.

The Google Billing permission is contributed by the SDK's Play Billing
dependency during manifest merging.

## Getting the SDK key into a dev build

Fastlane loads the tier's allowlisted `shared.env` and `app.env` values before
it shells out to `bun run build`, and Vite folds `VITE_`-prefixed
`process.env` vars into `import.meta.env` — that is the entire chain for a store
release.

The dev run-on-device scripts have no Fastlane in the path, so
[`runIos.sh`](../../../scripts/dev/runIos.sh) and
[`runAndroid.sh`](../../../scripts/dev/runAndroid.sh) read production's
`shared.env` through
[`exportRevenueCatKeys.sh`](../../../scripts/lib/exportRevenueCatKeys.sh). Without
it, a simulator or device build inlines no key,
[`createCapacitorPurchases()`](../../../packages/app-capacitor/src/billing/capacitorPurchases.ts)
returns the unavailable stub, and the billing panel offers no purchase to
exercise. Each script prints whether its platform's key made it in. An
already-exported value wins, so a one-off key can be passed inline.

## Sandbox events

A store-sandbox purchase — StoreKit sandbox, TestFlight, Play internal testing
— costs the tester nothing but reaches the RevenueCat webhook as an event
otherwise **indistinguishable** from a paid one: same type, entitlement, and
subscriber attributes. Only the event's `environment` field (`SANDBOX` /
`PRODUCTION`) differs.

Stripe-store events are exempt from the guard: RevenueCat marks Stripe
*test-mode* transactions `SANDBOX` too, and gating them would stop a tier that
tests direct Stripe checkout with test-mode keys from applying its own web
billing. Stripe's own attribution stands in for the guard: a foreign-mode
subscription resolves through neither the durable binding nor the exact `sub_…`
lookup, both of which run against that tier's own Stripe key and fail closed.

[`classifyRevenueCatEvent`](../../../packages/api/src/billing/revenuecatWebhook.ts)
therefore ignores sandbox events unless the tier sets
`REVENUECAT_ALLOW_SANDBOX_EVENTS=true`. It fails closed, so production omits the
variable; set it on the tier where native purchases are exercised, or sandbox
testing there looks like a webhook that silently does nothing.

- Both halves are ignored, not just grants. Applying a sandbox *revoke* against
  a production tier could disable sync an organization actually paid for.
- An ignored sandbox event is still recorded and acknowledged, so RevenueCat
  stops redelivering it, and the drop is logged with the event's type, store,
  and environment. The stored `revenuecat_webhook_events` row records both the
  `ignored` outcome and the uppercase `environment`, and the log line records
  the sandbox drop reason. It is claimed by event id, so flipping the flag on
  afterwards does **not** reprocess it — make a fresh purchase.
- An event with **no** `environment` is treated as production: RevenueCat has not
  always sent the field, and a redelivered old event must keep its paid meaning.

This tier-level policy is synced as a Worker secret by
[`packages/api/scripts/deployApi.sh`](../../../packages/api/scripts/deployApi.sh),
so, like the webhook secret, it reaches a deployed tier only through the API
deploy step.

## Product and organization policy

- Store products encode fixed capacity; they never carry Stripe-style item
  quantity. The webhook maps the product identifier to capacity 1, 5, or 10.
- Promotional grants use tier stems plus a `promotional:` prefix;
  capacity follows
  [canonical roster tiers](./revenuecat-billing.md#fixed-tiers), not native
  limits.
- A native grant is applied only to the buyer's personal organization. A grant
  aimed at a custom organization is recorded as ignored, even when the buyer is
  its admin.
- Adding members never changes the tier on any platform: members beyond the
  licensed capacity get no seat until the admin upgrades (through the store
  for a native subscription, or the billing panel for a Stripe one) or removes
  members ([plan changes](./billing-plan-changes.md)).
- Native option filtering uses the active-member count returned with the server
  billing snapshot, not a local directory projection, so a tier below the
  roster is never offered; the stores cannot refuse one server-side. If the
  roster still races a completed store purchase, the paid tier is activated
  and alerted rather than silently dropped.
- Store cancellation remains provider-managed. On web or native, the panel
  opens RevenueCat's exact management URL for the subscription. On iOS, the
  native shell presents StoreKit's management sheet; other provider URLs keep
  the external-page behavior. Conversely, a Stripe subscription can call the
  server cancellation endpoint from either web or native.
