# Infrastructure and Deployment Previews

Apply these checks during dependency upgrades whenever a repository manages
infrastructure, Workers, static assets, or host configuration.

## Terraform and OpenTofu

Read core, provider, and module upgrade guides, including intermediate major
migrations. Regenerate provider locks with the pinned CLI, preserving supported
platform hashes. Backend initialization/migration is also subject to the safety
gate. Inspect external data programs and provisioners before planning.

Use a full refreshed saved plan with locking and the real variables, for example
`terraform plan -input=false -out=<private-plan>`; with `-detailed-exitcode`,
0 and 2 are success and 1 is failure. Inspect `terraform show -json <private-plan>`.
Run `agent-tool dependencies check-terraform-plan <private-plan.json>` to check
supported JSON resource actions. It fails for every action containing `delete`,
including both replacement orders, unknown actions, incomplete/deferred plans,
failed checks, or opaque provider action invocations. It prints actions and
diagnostics without resource attribute values; it does not prove that a plan is
fresh, comprehensive, authentic, or that provider code has no hidden effects.
Older/unsupported plan formats that cannot establish completeness are skipped.
OpenTofu currently omits `complete` in its JSON format and is rejected by this
helper; report that limitation rather than adding a synthetic completeness flag.
Also inspect resource identity, drift, warnings, provider semantics, and any
effects outside resource actions. For an authorized apply, consume the exact
approved saved plan, not an uninspected newly generated plan.

Source: [Terraform JSON plan format](https://developer.hashicorp.com/terraform/internals/json-format).

## Wrangler and D1

Use the proposed pinned Wrangler for `wrangler deploy --dry-run` with the same
build/configuration/environment used by deployment. This checks bundling, not a
complete remote resource plan. Separately verify account, worker name, routes,
bindings, and resource IDs against the existing deployment and read migration
semantics. Review Durable Object deleted/renamed classes, D1 schema/data
migrations, storage resources, queues, containers, and deployment integrations.
Never infer "no destruction" from a successful bundle. Resource removals,
replacement, or unprovable remote effects skip the affected group.

Do not assume `wrangler d1 migrations list --remote` is read-only. The inspected
implementation initializes migration tracking with `CREATE TABLE IF NOT EXISTS`;
verify the pinned Wrangler version before using it. Verify database identity and
compare migration files with the database's configured migration tracking table
through audited read-only queries. A missing table, pending migration, or
unverifiable schema/data effects hold the affected upgrade/deployment group.
Never initialize schema merely to establish preview safety.

Wrangler runs a custom `build.command` again during deployment. Use supported
configuration referencing the same validated artifacts for both preview and
deployment, preventing another unvalidated build before upload. Bind the
artifacts, configuration, and pinned tool to the authorized commit, and recheck
their identities before upload and after relevant changes. Hold the affected
group if the pinned Wrangler cannot upload the validated output without
rebuilding it, or if the upload cannot be proven to match the preview.

Sources: [Wrangler command documentation](https://developers.cloudflare.com/workers/wrangler/commands/),
[D1 migration listing implementation](https://github.com/cloudflare/workers-sdk/blob/e3d186776fcc2e4b5cc4cfd7155591778a375957/packages/wrangler/src/d1/migrations/list.ts),
[migration table initialization](https://github.com/cloudflare/workers-sdk/blob/e3d186776fcc2e4b5cc4cfd7155591778a375957/packages/wrangler/src/d1/migrations/helpers.ts),
and [Wrangler custom builds](https://developers.cloudflare.com/workers/wrangler/custom-builds/).

## Web deployment caching safety

Whenever an upgrade deploys a site or Worker, verify before merging or deploying
to production (against a local preview such as `wrangler dev` or a
non-production tier), and repeat against the live site after deployment, that
missing files under long-lived asset paths (`/assets/`, `/_astro/`,
`/_next/static/`) return `404` without `immutable` or a long `max-age` across
all three request forms:

- plain `GET` for a nonexistent path under each prefix;
- navigation requests (`Sec-Fetch-Mode: navigate`): on Cloudflare Workers with
  `not_found_handling` set to `single-page-application` or `404-page` and
  compatibility date `2025-04-01` or later (or
  `assets_navigation_prefers_asset_serving`), unmatched navigations bypass the
  Worker script unless routed through it via the
  `assets_navigation_has_no_effect` compatibility flag (which still lets hits
  serve directly from static assets) or path-scoped `assets.run_worker_first`
  (such as `["/assets/*"]`, remembering that `_headers` does not apply to
  Worker-generated responses unless the Worker sets or forwards them); and
- conditional requests sending `If-None-Match` with the `ETag` returned by the
  missing path itself (or by its fallback document, such as `404.html` or the
  SPA `index.html`), expecting `404` without a long cache rule rather than a
  `304` that renews one.

Also confirm that an existing asset under each prefix still returns its expected
`Cache-Control` and security headers, and preserve genuine non-asset app routes
under those prefixes with short or revalidated caching rather than breaking them
with overly broad 404 rules. If a pre-deploy check fails because of the upgrade,
fix or hold the affected deployment group; repair any live-site regression before
considering the deployment complete.

Source: [Cloudflare Workers static assets routing](https://developers.cloudflare.com/workers/static-assets/routing/).

## Ansible

Check controller Python, ansible-core, collections/roles, and target Python
support together; read porting guides. Inspect all tasks and invoked scripts
before `ansible-playbook --check --diff` with the real inventory and variables.
`check_mode: false` forces mutation even with `--check`; unsupported modules and
conditions based on registered results can omit effects. Inspect deletion,
recreation, service/data reset, and package removal semantics beyond the diff.
Skipped or opaque tasks are a safety gap, not a clean preview. Redact diffs.

Source: [Ansible check mode limits](https://docs.ansible.com/projects/ansible/latest/playbook_guide/playbooks_checkmode.html).
