# Operations and Diagnostics

Operational runbooks, internal support surfaces, and error or analytics
telemetry. For deployment topology, secrets, and release order, start with
[infrastructure and deployment](../infrastructure.md).

## Environment resets

- [Greenfield environment reset](greenfield-reset.md): destroying and
  rebuilding application infrastructure and data for an environment.
- [Greenfield reset releases](greenfield-reset-releases.md): releasing and
  verifying every supported app after an infrastructure reset.
- [Soft-reset Terraform drift checks](soft-reset-drift.md): refreshed-resource
  drift checks run by the web-only soft-reset command.

## Disaster recovery

- [Disaster recovery](disaster-recovery.md): what devices do after a database
  restore, a lost session store or blob bucket, or a compromised server, and
  what to do before and after a restore.
- [Transparency witnessing](../../keying-design/witnessing.md): C2SP witnessing
  flow, transitional Cloudflare Worker witness setup
  ([`packages/witness`](../../../packages/witness/) + Terraform), and
  config-only cutover to external C2SP witness networks.

## Support and diagnostics

- [Telemetry](telemetry.md): start here for where each kind of telemetry is
  delivered and how to look at it.
- [Root operator API](root-operator-api.md): internal `/root` staff routes,
  access controls, audit trails, and account suspension.
- [Private error diagnostics](sentry.md): client, mobile, and desktop Sentry
  reporting and privacy boundaries.
- [API error diagnostics](api-sentry.md): server-side Sentry capture for HTTP
  and WebSocket errors.
- [Error text privacy and secret redaction](error-privacy.md): allowlist-first
  error policy, shared secret redaction, and audited sink inventory.
- [Hosted click analytics](click-tracking.md): `@a2f0/ct-client` setup on the
  website and browser app.
