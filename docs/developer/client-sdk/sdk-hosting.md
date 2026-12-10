# Hosting browser SDK clients

Set `apiBaseUrl` to the API your host uses. Hosted Tearleads APIs allow CORS from
every origin, including new SDK hosts without a server configuration change.
Requests authenticate with bearer tokens and retain the
[signed protocol's](../../protocol-specification.md) verification requirements.

Browser requests must not use cookie credentials (`credentials: "include"`).
By default the API returns `Access-Control-Allow-Origin: *` without
`Access-Control-Allow-Credentials` (operators can optionally override this with
a comma-separated `API_CORS_ORIGINS` allowlist in
[`corsOrigins.ts`](../../../packages/api/src/corsOrigins.ts)). It explicitly
allows the authorization, content-type, and protocol request headers and exposes
protocol response headers, including the API build version and `Server-Timing`
([`routeApp.ts`](../../../packages/api/src/routeApp.ts)).

[Stripe checkout](../billing/stripe-checkout-client.md) and portal return URLs require
approval in the API's separate `API_BILLING_RETURN_ORIGINS` allowlist. API
access from an SDK host does not make that host an approved billing redirect
target. Use an approved return page or have the API operator configure your
origin before starting hosted checkout.

The [deployment script](../infrastructure.md) derives billing origins from each
tier's app and demo hosts and the native app loopback origins. An explicit
comma-separated `API_BILLING_RETURN_ORIGINS` setting replaces those defaults;
wildcards and URLs with paths are rejected before deployment. Local servers
default to an empty billing return list, so local hosted checkout also needs
explicit configuration.
