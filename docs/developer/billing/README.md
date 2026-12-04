# Billing Implementation Guides

Organization sync subscription workflows across RevenueCat, Stripe, the App
Store, and Google Play, plus lapse and billing-purge recovery.

## Subscriptions and checkout

- [RevenueCat billing](revenuecat-billing.md): capacity tiers, web lane
  entitlements, and webhook synchronization.
- [RevenueCat native stores](revenuecat-native-stores.md): App Store and Play
  Store differences from the web billing lane.
- [Stripe checkout client](stripe-checkout-client.md): embedded card checkout
  and billing panel integration on the web.
- [Changing plans](billing-plan-changes.md): upgrading and downgrading tiers on
  web and native stores.
- [Billing history](billing-history.md): admin-only billing ledger combining
  durable subscription and invoice records.
- [Payment provider MCP and CLI operations](payment-provider-mcp.md): operator
  guide for provisioning and auditing the billing catalog.

## Lapse and purge recovery

- [Billing lapse purge and recovery](billing-lapse-recovery.md):
  `disabled -> deleting -> purged` transitions and re-provisioning.
- [Billing-purge recovery](billing-purge-recovery.md): fresh derived
  replacement IDs, owner multi-device convergence, fresh shares for re-invited
  members, and reserved purged IDs (see also
  [peer ownership](../../sync/peer-ownership.md#billing-purge-recovery)).
