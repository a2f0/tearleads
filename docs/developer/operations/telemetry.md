# Telemetry

What the apps and the API report once deployed, where each kind is delivered,
and how to look at it. Start here, then follow the links for collection
policies and setup.

## Where it goes

| Telemetry | Delivered to | Look at it in | Details |
| --- | --- | --- | --- |
| API errors: HTTP 5xx, WebSocket handshakes, background and scheduled work | Sentry, `tearleads-api-<tier>` | [Sentry](#sentry) | [API error diagnostics](api-sentry.md) |
| Client errors: web, Android, iOS, desktop | Sentry, `tearleads-<target>-<tier>` | [Sentry](#sentry) | [Private error diagnostics](sentry.md) |
| API requests that got no response | The client's Sentry project | [Sentry](#sentry) | [API network failures](../api/api-network-failures.md#reporting-to-sentry) |
| Thumbnails a device could not draw | The client's Sentry project | [Sentry](#sentry) | [Attachment thumbnails](../client-sdk/thumbnails.md#anonymous-telemetry) |
| API request timings, statement counts, and console output | Cloudflare Workers Logs | [Workers Logs](#workers-logs) | [API request cost](../api/api-request-cost.md) |
| Scheduled job runs | The API database, `job_runs` | [Root console](#scheduled-jobs) | [Root operator API](root-operator-api.md#scheduled-jobs) |
| Blob garbage collection pings | Healthchecks.io | [Healthchecks](#scheduled-jobs) | [Attachment retention](../../sync/attachment-retention.md#operations) |
| Clicks on the website, web app, and demo | CT, `https://ct.a2f0.net/v1/clicks` | [CT dashboard](#click-analytics) | [Hosted click analytics](click-tracking.md) |

`<tier>` is `staging` or `production`; `<target>` is `web`, `android`, `ios`, or
`electrobun`. Local development sends none of this.

System Monitor's logs and request counts stay on the device. **Copy report for
support** copies the counts and only allowlisted, content-free log lines; it
leaves out free-form entries, and we see the report only if someone sends it.
The [metrics site](../../../packages/metrics/README.md) shows repository and
benchmark history, not telemetry from running apps.

## Sentry

Sign in at [sentry.io](https://sentry.io/), choose the `tearleads` organization,
and open **Issues** for the [project](sentry.md#account-setup) you need. Each
target and tier has its own project, so pick the project before filtering.

Start from where the failure was caught:

| `diagnostic_source` | Projects | Meaning |
| --- | --- | --- |
| `request-error` | API, desktop | An HTTP request answered 500 or above; on desktop, a failed main-process action such as a download |
| `websocket-error` | API | A failed WebSocket handshake |
| `background-error` | API, desktop | A failure that was logged without changing the response, or one in scheduled work; on desktop, a saved download that could not be revealed |
| `boundary` | Clients | A view crashed and showed its error boundary |
| `log` | Clients | A handled error the app passed to its logger |
| `unhandled-error`, `unhandled-rejection` | Clients | Nothing caught it |
| `api-network` | Clients | An API request got no response (a `warning`) |
| `thumbnail` | Clients | A thumbnail could not be drawn (a `warning`) |

Then narrow by tag:

- **API**: `api_operation`, `api_error_code`, `api_route`, `api_method`, and
  `api_response_status`. The operations and codes are listed in
  [`apiVocabulary.ts`](../../../packages/diagnostics/src/server/api/apiVocabulary.ts).
- **Clients**: `area` (the mini-app, or `electrobun-main` for the desktop main
  process) and `api_version`, the API build the client last heard from.
- **Network failures**: `api_network_class`, `api_network_route`, and
  `api_network_probe`.
- **Thumbnails**: `thumbnail_stage`, `thumbnail_source`, and `thumbnail_error`.
- **Any project**: `release`, which ends in the full commit, such as
  `tearleads-api@<git-sha>`.

Example searches:

```text
diagnostic_source:request-error api_route:"/documents/{documentId}/sync"
diagnostic_source:background-error api_operation:billing.seat-sync
api_error_code:PG_POOL_TIMEOUT
diagnostic_source:api-network api_network_probe:unreachable
```

Client messages are placeholders by design. Read the source-mapped stack, `area`,
and breadcrumbs instead. No report carries a user, document, or request
identifier; to find an API error's request in Workers Logs, match its route,
status, and time.

### When Sentry looks empty

Few or no events does not mean nothing failed:

- **Client reporting is opt-in and starts off.** Only devices with **Settings >
  General > Share anonymous telemetry** turned on report anything
  ([consent](sentry.md#consent)). API reports do not depend on it.
- **Counts are samples.** Clients and the API deduplicate reports and drop those
  over a [local budget](sentry.md#collection-policy). Use Workers Logs for API
  error rates.
- **A build without a DSN reports nothing.** Neither do local desktop builds or
  debug and sideloaded mobile builds.
- **Some failures stay out.** Expected 4xx responses, cancelled requests, and
  browser-extension errors are not reported. The website and demo never report
  errors to Sentry.

To prove a project receives events after a release, follow the
[staging verification](sentry.md#source-maps-and-verification).

## Workers Logs

In the Cloudflare dashboard, open the API Worker's **Observability** tab. The
Workers are `tearleads-platform-api-staging` and `tearleads-platform-api-prod`.

- **Request timings**: filter on `event` equal to `api.request.cost` and group by
  `route`. [Reading the log](../api/api-request-cost.md#reading-the-log)
  explains the fields.
- **Error rates**: add a filter on `status` at or above 500. These lines are not
  budgeted or deduplicated like Sentry reports; only CORS preflights and requests
  the Worker refuses before the app runs log none.

For a live view, run this from the repository root:

```sh
bun run agent-tool bun x wrangler --cwd packages/api -- \
  tail tearleads-platform-api-staging --format json
```

## Scheduled jobs

- **Root console**: open the Root app as an
  [operator](root-operator-api.md#root-access). **Jobs** shows each job's health,
  runs, step errors, and captured output. **Reports > Operations health** lists
  billing maintenance that is failing or overdue.
- **Healthchecks.io**: the hourly blob garbage collector pings its tier's check
  when it starts, succeeds, or fails. A missing success ping means the run
  failed, was cut off, or never started. A failed ping never fails the run, so
  confirm against **Jobs** before acting.
- **Sentry**: failed steps also report as `background-error`.

## Click analytics

The CT dashboard needs an administrator session. Registration is disabled, so an
administrator creates accounts with CT's CLI; see the
[CT repository](https://github.com/a2f0/ct). Our clicks are recorded under site
`tearleads`, environment `production` or `staging`, and app `website`,
`web-app`, or `demo`.

Clicks are undercounted by design. The web app and demo send them only after the
same opt-in as client errors, and every app honors Global Privacy Control and Do
Not Track. Clicks are kept for 90 days.

## Adding telemetry

New fields need review against the
[collection policy](sentry.md#collection-policy) and the
[error text privacy rules](error-privacy.md). Add a row to the table above when
something new leaves a device or the API.
