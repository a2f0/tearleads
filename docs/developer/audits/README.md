# Audits and Evaluations

Procedures and findings for protocol, database, dependency, test-suite, and
agent-discoverability audits. For routine local validation and lint gates, see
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

## Optimization and evaluation findings

- [Test optimization findings](test-optimization.md): shard balancing, timing
  tables, and suite runtime reductions.
- [Local Scope evaluations](scope.md): running Microsoft Scope agent
  evaluations against repository snapshots.
- [Scope discoverability pilot findings](scope-baseline.md): baseline
  discoverability measurements and follow-ups.
