# Formal Model Audit and Recommendations

Audit the existing TLA+ models and recommend fixes or additions in the report.
Do not implement those recommendations during the audit, including in scratch
copies. Models, configurations, negative controls, trace fixtures, registries,
and model documentation remain unchanged. Implementation belongs to a separate
follow-up task; do not create or commit a model-change branch.

The models do not prove the code correct. They explore rules within configured
bounds, and their assumptions and mappings to production must also be audited.

## Audit existing coverage

Use the saved baseline from `formal/README.md` and the model index
`formal/models.md`, and read the documentation of modules assigned to this
batch. Inventory all models within the requested audit scope in the coverage
ledger, including those unrelated to a candidate; assign each to one work item
and queue any that do not fit the current batch. Review the actual `.tla` and
`.cfg` files, registered configurations in `formal/protocol-models.txt`,
negative controls in `scripts/protocol/protocolNegativeControls.ts`, and trace
projections.

- Compare model actions, guards, and assumptions with the production call
  paths. Identify where a model describes a proposed fixed rule while
  production still behaves like a vulnerable negative control.
- Check that invariants and temporal properties express the claimed harm,
  including the no-brick rule. Look for missing behaviors, vacuous properties,
  and bounds or fairness assumptions that exclude a reachable failure.
- Check that negative controls exercise the intended rule and name the
  expected violation. Review abstraction maps and trace coverage for drift.
- Report model defects and coverage gaps even when no production bug is
  confirmed. Distinguish a model counterexample from a verified production
  finding, and do not treat a passing bounded check as proof of correctness.

Defects that earlier audits found, worth checking on every model:

- A negative control named in `formal/models.md` or a model `.md` but missing
  from every `scripts/protocol/*NegativeControls.ts` registry.
- A module with no registered negative control at all.
- Invariants that restate an action's own guard, or hold by `TypeOK`, so they
  cannot fail.
- A liveness property narrower than the documented claim, such as read
  currency standing in for "read or write".
- Environment actions that are honest by construction (a served page equal to
  the true state), so the refusal rule under test is never exercised against
  forged input.
- Actions that fire unconditionally where production can refuse (a group
  advance that always rematerializes), which assumes the atomicity under test.
- No resource bounds: depth, history length, and caps are absent, so a commit
  the API later refuses to verify is invisible.
- Trace projections that replay only some verifier entry points. List the
  production verifier calls and options they skip.
- Assumptions stated only implicitly, such as "anything the API commits,
  clients accept" or "owner and sender tabs observe timeouts identically".
  State them as boundaries, because parity and data-integrity findings live
  there.
- State-machine no-op refusals where a coded error leaves an active workflow in
  the same state, causing an unbounded retry loop or silent drop.

## Run existing checks

Use the mise-pinned Java and TLA+ tools for checks relevant to the audited
scope, without changing model inputs or registering new cases:

```sh
bun run agent:run -- bun run check:protocol-models
bun run agent:run -- bun run check:protocol-negative-controls
bun run agent:run -- bun run lint:formal-maps
bun run agent:run -- bun run check:no-brick-projection
bun run agent:run -- bun run check:protocol-traces
bun run agent:run -- bun run check:protocol-projection
```

Run these once per clean audited revision while establishing the baseline,
logging each command's receipt and exit code to the durable audit directory.
Copy the retained raw logs there before checkpointing; inspect bounded excerpts
with `bun run agent:logs <path>`.
Record running checks in the checkpoint; resumes inspect their status and
reuse completed results after the validation in
[`batching.md`](batching.md). Auditors read relevant summaries instead of
re-running TLC. Keep passing logs out of conversation context. Extract
per-configuration generated and distinct state counts and depth from the
`check:protocol-models` log for the final report. A completed suite does not
mark unread models as reviewed.

Keep logs, TLC metadata, and captured counterexamples outside the checkout. To
inspect an existing configuration directly, follow
[`runTlc`](../../../../scripts/protocol/tlcTools.ts) in
`scripts/protocol/tlcTools.ts` and use a scratch `-metadir`. Do not regenerate
fixtures or patch a model to make a finding reproducible. If existing coverage
cannot express the finding, report the gap and the validation a follow-up must
perform. Record checks not run and why.

## Classify each finding

Model-shaped findings change which behaviors are allowed over time:

- a client refusal or acceptance rule, including which membership or
  checkpoint option a verifier applies to a served projection;
- a commit-time guard or lock discipline in the API, such as a check-then-write
  race or a deleted row whose head remains current;
- ordering and monotonicity, such as checkpoints, rollback of a slot or head,
  or adoption of a pending write;
- recovery reachability, such as keyrings, rewraps, and stale bundles;
- data-integrity state machines, such as cross-tab connection/timeout/port
  retirement, transaction rollback and cache invalidation, purge/restore/reset
  atomicity, staged-baseline refusal handling, and realtime budget admission.

Not model-shaped: byte canonicalization, hashing and sort order, cryptographic
primitive use, schema validation, and authorization leaks with no state
machine. Record the reason and name the unit, property, or parity test that
should cover the finding instead.

## Recommend follow-up model work

For each model-shaped finding, name the existing module that should cover it,
or propose a new module if none fits:

| Finding shape | Module |
| --- | --- |
| Client refusal rule that honest data can trigger | `formal/container-keying/NoBrickedDevice.tla` |
| Grant subject or roster scope | `formal/container-keying/ContainerGrantScope.tla` |
| KEK, keyring, or wrap recovery | `formal/container-keying/KeyringReachability.tla` |
| Document sync, baseline, unlink, or tail settlement | the matching module in `formal/document-sync/` |
| Nothing fits | propose a new module beside the closest existing one |

Describe the recommendation in the report, without implementing it:

1. The missing or incorrect behavior, the production seam it maps to, and the
   rule or parameter and invariant or temporal property needed to express it.
2. The proposed fixed and vulnerable configurations, negative control, and
   expected violated property. Mark an expected counterexample as proposed
   unless it was actually observed with existing checks.
3. Any needed abstraction-map, model-documentation, registration, or trace
   projection updates and regression scenarios.
4. The follow-up validation commands, bounds, and expected outcomes, including
   the no-brick check. Do not invent state counts or claim unrun checks passed.

Recommend extending an existing module when its abstraction already contains
the needed objects. Recommend a new module when extending one would exceed
its documented boundary.

## Assess proposed client refusals

Evaluate every proposed client refusal against the no-brick rule using the
existing models and production paths. If validation needs a new parameter in
`NoBrickedDevice`, recommend that follow-up and require its honest
configuration to satisfy `DeviceEventuallyCurrent` and
`HonestServerNeverRefused`. Record that validation as pending; do not add the
parameter during the audit or describe the proposal as model-checked. A
refusal known to fail either property bricks devices and is not a valid fix.

## Report the model audit

For each finding, state one of:

- `TLA+: <module>; existing coverage: <coverage or gap>; observed checks:
  <results or not run>; recommended changes: <proposal>; pending validation:
  <checks needed>.`
- `Not model-shaped: <reason>; regression test: <test to add>.`

Summarize any observed counterexample step by step, with its configuration,
bounds, and actual state counts. Separate existing check results from proposed
work, and state that no formal-model changes were made during the audit.
