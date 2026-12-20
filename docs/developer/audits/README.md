# Audits

Procedures and findings for protocol, database, dependency, and test-suite
audits. For routine local validation and lint gates, see
[verification](../verification.md) and
[static analysis](../static-analysis.md).

## Audit procedures and policies

- [Combined efficiency audits](combined-efficiency-audits.md): coordinating
  database and protocol efficiency audits on one revision.
- [Audit usage receipts](audit-usage-receipts.md): token usage capture and
  issue-publication verification for audit skills.
- [Dependency audit policy](dependency-audit.md): `bun audit` triage,
  exceptions, and compatibility notes (see also
  [dependency maintenance](../../dependency-upgrades.md)).

## Optimization findings

- [What the engine cutover lost](engine-cutover-gaps.md): jobs of the old client
  runtime that nothing does now, and jobs the test harness does for the app.
- [Engine functions that nothing calls](engine-uncalled-functions.md): which are
  dead, which jobs other code does now, and which jobs were lost.
- [Page WASM callers](page-wasm-callers.md): what still needs
  `tearleads_wasm_bg.wasm` in the browser page, and an order for removing it.
- [Sign-in workflows](sign-in-workflows.md): what the page still does for
  sign-in, devices and local containers, what a dishonest server could do with
  each step, and an order for moving it into the engine.
- [Test optimization findings](test-optimization.md): shard balancing, timing
  tables, and suite runtime reductions.
- [Bob and Alice coverage map](bob-and-alice-coverage.md): what each
  multi-party scenario establishes, what other suites cover, and a verdict for
  each file.
