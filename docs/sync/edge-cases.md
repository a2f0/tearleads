# Sync engine edge cases and expected outcomes

A behavioral spec for the client sync engine: what each failure or edge case
does and whether that is intended. Explorer's diagnostics hub (**Outgoing**
write queue and **Sync Lanes** tabs) is read against it, and System Monitor
embeds queue and lane telemetry in exported support reports; update it when
behavior changes.

## Contents

- [Failure-isolation model and queue statuses](./edge-cases/model-and-statuses.md)
  - [The failure-isolation model](./edge-cases/model-and-statuses.md#the-failure-isolation-model)
  - [Queue statuses](./edge-cases/model-and-statuses.md#queue-statuses)
- [Edge cases](./edge-cases/scenarios.md#edge-cases)

## Related recovery docs

- [Orphan and container recovery](./orphan-and-container-recovery.md): Explorer
  Recovery for last-link and tombstone-held orphans, [`pruneRegainedAccessTombstones`](../../packages/api/src/workflows/regainedAccessTombstones.ts)
  and observation-generation fences, dormant retained metadata retention, and
  deletion resurrect-race / orphan cleanup guards.
- [Interruption safety](./interruption-safety.md): crash and lost-ack recovery
  across multi-request upload and move flows.
