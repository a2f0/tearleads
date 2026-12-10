# Optimization decisions

Source-controlled architectural rulings, tradeoff records, capability trades,
and declined or refuted proposals for Tearleads optimization passes.

Where [`results/`](../results/README.md) records **what moved** numerically at
each epoch checkpoint, `decisions/` records **why**: which protocol, database,
client SQLite, and realtime mechanisms were chosen, what security or
convergence guarantees constrain them, and which plausible optimizations were
deliberately rejected so future passes do not re-litigate or re-introduce
unsafe shortcuts.

## Documents

- [Prior epochs (`Epoch 2` and `Epoch 3`)](prior-epochs.md): settled security,
  caching, reload, and measurement invariants established in earlier passes.
- [Epoch 4 decisions](epoch-4.md): ranked `D*` (database) and `P*` (protocol)
  proposals, architectural designs for cold hydration (#3497, #3498, #3499,
  #3500), cross-layer interactions, and declined candidates.
- [Epoch 5 decisions](epoch-5.md): the queue after device chains, signed
  content-key bundles, and background indexing landed; measurement repairs;
  open items whose safety argument did not close; and declined candidates.

## Decision statuses

Every entry in an epoch decision log carries one of six statuses:

| Status | Meaning |
| --- | --- |
| `open` | Measured and plausible, but a safety condition is unverified or an owner's ruling is needed; not in the active queue |
| `planned` | Accepted for the active epoch queue with a measured baseline and target slice, not yet merged |
| `shipped` | Merged to `main` with PR number and checkpoint id recorded |
| `capability-trade` | Shipped or accepted with an explicit cross-dimension or UX tradeoff documented alongside its measurement |
| `refuted` | Investigated and found false on the facts (the cost it targeted is not where the proposal said) |
| `declined` | Evaluated and rejected (with the security invariant, race condition, or negative measurement that ruled it out) |

## Maintenance rules

1. **Record before or alongside implementation.** When `full-optimization`
   triages an epoch queue, record the planned `D*` and `P*` decisions and
   known declined candidates in `decisions/epoch-<n>.md`.
2. **Update status as PRs land.** Move entries from `planned` to `shipped`
   (citing the PR number and `results/epoch-<n>` checkpoint id) or `declined`
   (when a proposal's proof or measurement does not close).
3. **Preserve negative results.** A proposal dropped because of cross-tab
   SQLite sharing, `READ COMMITTED` snapshot skew, untrusted-listing security
   rules, or zero measured gain is as valuable to keep as a shipped win.
