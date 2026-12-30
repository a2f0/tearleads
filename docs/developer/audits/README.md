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

Open follow-up items from completed migration audits live in GitHub issues
(for example [#4687](https://github.com/a2f0/tearleads/issues/4687)) rather
than in long-lived audit checklists here.

- [Test optimization findings](test-optimization.md): shard balancing, timing
  tables, and suite runtime reductions.
- [Bob and Alice coverage map](bob-and-alice-coverage.md): what each
  multi-party scenario establishes, what other suites cover, and a verdict for
  each file.
