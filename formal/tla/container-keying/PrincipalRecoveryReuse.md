# Principal recovery reuse

[`PrincipalRecoveryReuse.tla`](./PrincipalRecoveryReuse.tla) checks how
authenticated principal-history recovery is reused. An honest server
advances the organization directory [head](../../../docs/glossary/sync.md#head);
a group revocation is a rotation committed with a directory successor, so it is
an advance. Each workflow operation reads the server-current head once (the bare
discovery read), then recovers that exact head. A completed local stage of the
pinned head is accepted without a confirmation read, and stored current
artifacts that fail verification are replayed online instead of refused. Later
collections in the same operation reuse the recovered directory until a realtime
organization hint or a durable pin past a memoized head evicts it. The memo
never outlives its operation, and a value it hands out stays bound to its
producer's lifetime until it is used. Organization provisioning primes the
founding heads the device signed: after the server acknowledges the commit and
the bootstrap pins them, the ordinary verifier checks the device's own states
into completed durable stages in a later step. That step is bound to the
provisioning identity and database and writes nothing once either changed.
Priming writes no memo entry, so the first recovery still discovers and only
skips the confirmation read.

| Model action or predicate | Production seam |
| --- | --- |
| `ServerAdvance` | `commitOrganizationGroupPolicy` commits a group successor with its directory successor |
| `Hint` | [`apply_org_read_model_response`](../../../packages/core/crates/tearleads-client/src/repos/org/org_read_model_apply.rs) applies a hinted read-model change routed from `OrganizationReadModelChanged` in [`apply_server_hint_message`](../../../packages/core/crates/tearleads-engine/src/sync/transport/realtime_hints.rs) and [`WasmSyncRuntime.apply_ws_frame_effects`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime_events.rs), alongside [`Events.invalidateAccessState`](../../../packages/client-sdk/src/client/runtime/events.ts) |
| `AdmitPin` | [`advance_principal_policy_checkpoint`](../../../packages/core/crates/tearleads-client/src/repos/principals/principal_policy_checkpoints.rs) admits a verified head as the durable pin inside [`persist_verified_history_rows`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_persist.rs) and [`commit_warmed_group_policies`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_principals.rs) |
| `ProvisionPin` | [`persist_registration_state`](../../../packages/core/crates/tearleads-engine/src/auth/register_persist.rs) and [`persist_organization_bootstrap`](../../../packages/core/crates/tearleads-engine/src/auth/register_persist.rs) pin the acknowledged founding heads atomically |
| `SwitchScope` | the host replaces the identity or database ([`WasmSyncRuntime.set_session`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime.rs), [`createDomainScope`](../../../packages/client-sdk/src/data/shared/domainScope.ts), `Database.client`) |
| `FinishPrime` | [`build_primed_bootstrap_projections`](../../../packages/core/crates/tearleads-engine/src/auth/register_priming.rs) builds the founding projections and [`WasmSyncRuntime.install_credentials`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_step_setup.rs) applies `PrimedBootstrapProjections.apply_to_executor` only when the installed executor matches the provisioned user |
| `Interrupt` | [`save_principal_history_stage`](../../../packages/core/crates/tearleads-client/src/repos/principals/principal_history_stages.rs) persists an incomplete page boundary |
| `StoreRejectedCurrent` | [`walk_and_verify_page`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_walk.rs) stages verified history pages before [`verify_and_build_current_bundle`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_bundle.rs) and [`verifyPrincipalPolicyCurrent`](../../../packages/crypto/src/keying/principalPolicyCurrent/principalPolicyCurrent.ts) check the current artifacts |
| `BeginOperation` / `EndOperation` | [`GroupPolicyWarmupStep.for_projections`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_policy_warmup.rs) scopes one `StagedGroupPolicyWarmup` batch to the pass, and `read_group_now` reads the directory and one group for a single attempt at a change |
| `MemoUsable` | [`policy_satisfies_target`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_principals.rs) checks cached heads before [`GroupPolicyWarmupStep.start_next_target`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_policy_warmup.rs), [`GroupPolicyWarmupStep.try_load_local_group_bundle`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_policy_warmup.rs), and [`GroupPolicyWarmupStep.load_checkpoint`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_policy_warmup.rs) |
| `BeginReuse` | [`try_load_cached_principal_history`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_bundle.rs) and `GroupPolicyWarmupStep.start_next_target` / [`verify_group_bundle_core`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_policy_warmup.rs) verify and hand out a cached head against the local checkpoint |
| `ExpireProducer` | the producing call's `stillCurrent` ends or `WasmSyncRuntime.install_credentials` retires the in-flight pass via [`WasmSyncRuntime.cancel_inflight_live_sync`](../../../packages/core/crates/tearleads-runtime/src/sync/sync_state.rs) |
| `FinishReuse` / `CancelDerive` | [`ProjectionVerificationCancelledError`](../../../packages/client-sdk/src/data/keyingProjectionVerification/cancellation.ts) cancels an expired caller, and `commit_warmed_group_policies` commits warmed heads only after [`FetchVerifiedProjectionStep`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_projection.rs) finishes |
| `BeginCollect` | [`fetch_and_verify_principal_policy_history`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history.rs) (via [`PolicyPageWire.parse_page`](../../../packages/core/crates/tearleads-engine/src/admin/history/policy_history_parse.rs) and [`assert_or_pin_page_state_hash`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_step_resume.rs)) and [`sync_principal_policy_with_resolver`](../../../packages/core/crates/tearleads-engine/src/sync/trust/principal_sync_fetch.rs) start an online history read |
| `ConditionalDiscovery` / `UnchangedNamesHeld` | [`build_policy_fetch_path`](../../../packages/core/crates/tearleads-engine/src/sync/trust/principal_sync_fetch.rs) sends the pinned head as `ifVersion` and `ifStateHash`, and [`verify_unchanged_policy_response`](../../../packages/core/crates/tearleads-engine/src/sync/trust/principal_sync_fetch.rs) accepts `unchanged` only when the returned head matches the local checkpoint pin; any other reply reads pages unconditionally |
| `BeginDerive` | [`read_group_now`](../../../packages/core/crates/tearleads-engine/src/admin/group_change_reads.rs) (parsing the directory through `parse_organization_authority_descriptor`) and [`GroupPolicyWarmupStep.finish_referenced_group_verify`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_policy_warmup_verify.rs) derive referenced group heads from the verified directory |
| `FinishCollect` | `try_load_cached_principal_history` skips the read for a completed stage of the pinned head, `fetch_and_verify_principal_policy_history` replays online when stored current artifacts are rejected, and [`finalize_verified_history`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_persist.rs) commits the verified prefix and pin |
| `FinishCollectResumed` / `ResumeRequiresVerifiedPrefix` | [`try_resume_verified_history`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_resume.rs) and [`plan_walk_start`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_step_resume.rs) continue a pinned or conditional read from an earlier local prefix only after verifying its format-v2 Merkle frontier, root, entries, and checkpoint binding; any partial or corrupted prefix falls back to genesis |
| `AbortCollect` | `save_principal_history_stage` returning `RepoError.Conflict` and `advance_principal_policy_checkpoint` returning `RepoError.RollbackDetected` or `RepoError.EquivocationDetected` when the durable pin changes during recovery |
| `FreshPerOperation` | the discovery read in `fetch_and_verify_principal_policy_history` and `sync_principal_policy_with_resolver` runs once per operation, conditional or bare |
| `NoStaleAfterHint` | `apply_server_hint_message` (`OrganizationReadModelChanged`), `WasmSyncRuntime.apply_ws_frame_effects`, and [`DefaultSyncLaneExecutor.clear_prefetched_doc_caches`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_caches.rs) drop cached state after a hint so a later collection rediscovers |
| `NoRollback` | [`assert_no_checkpoint_rollback`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_persist.rs) inside `finalize_verified_history` and the durable monotonicity guard in `advance_principal_policy_checkpoint` |
| `ReuseCoversPin` | [`check_page_principal_checkpoints`](../../../packages/core/crates/tearleads-engine/src/admin/org/org_read_model_apply.rs) and `GroupPolicyWarmupStep.load_checkpoint` reload durable pins through [`get_principal_policy_checkpoint`](../../../packages/core/crates/tearleads-client/src/repos/principals/principal_policy_checkpoints.rs) and compare them in head order |
| `NoUseAfterProducerExpiry` | [`SharedRequestScope`](../../../packages/api-client/src/sharedRequestScope.ts) tracks `stillCurrent` across requests, and [`DefaultSyncLaneExecutor.carry_over_caches_from`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_caches.rs) refuses cross-user cache reuse |
| `PinCommitted` | [`register_user`](../../../packages/core/crates/tearleads-engine/src/auth/register.rs) and [`provision_organization`](../../../packages/core/crates/tearleads-engine/src/auth/register_org_create.rs) pin and prime only after [`validate_registration_response`](../../../packages/core/crates/tearleads-engine/src/auth/register_types.rs) or [`submit_organization_creation`](../../../packages/core/crates/tearleads-engine/src/admin/org/org_create.rs) acknowledges the commit |
| `NoPrimeAfterScopeSwitch` | `save_principal_history_stage` and [`save_principal_history_prefix`](../../../packages/core/crates/tearleads-client/src/repos/principals/principal_history_stages.rs) commit inside [`run_in_savepoint`](../../../packages/core/crates/tearleads-client/src/repos/mod.rs), and `WasmSyncRuntime.set_session` / `WasmSyncRuntime.install_credentials` drop `WasmSyncRuntime.primed_bootstrap` on user switches |

Production is not atomic. A collection reads the server and local pins, then
stores its entry; a hint or pin change can land in between. The model splits
that into `BeginCollect` or `BeginDerive` and `FinishCollect`, and holds each
collection to the hint floor at which its reads began: one in flight when a
hint arrives may finish with its pre-hint view, but its stored entry carries
the pre-read epoch and is evicted before any later collection uses it. Reuse is
two steps as well: a value handed out to one collection may outlive its
producer, so the use checks the composite lifetime and is cancelled if the
producer expired. Admission also rechecks durable pins at the use.

Discovery is conditional (#2711): the device names the head of its held
verified prefix, and the server may answer `unchanged` instead of a page.
`ConditionalDiscovery` does not trust that flag. The reply names the server's
current head, which may be any head relative to the held one; the device reuses
its held head only when the two are equal, and otherwise reads the first page
exactly as `BeginCollect` does. With the guard the pinned head is therefore the
bare read's head, so the positive configuration reaches no new states; the
action exists so that dropping the guard is checkable.

The positive configuration explores three heads, three operations and two hints.
Twelve negative controls in
[`scripts/protocol/negative-controls/protocolHistoryNegativeControls.ts`](../../../scripts/protocol/negative-controls/protocolHistoryNegativeControls.ts)
disable one guard each:

- `DiscoverEachOperation = FALSE` (with hints disabled) violates
  `FreshPerOperation`: trusting the newest completed local head instead of
  discovering misses a revocation committed before the operation began.
- `ShortcutRequiresComplete = FALSE` violates `AcceptedHeadVerified`: skipping
  the read for partial progress accepts a head whose history was never checked.
- `ReplayRejectedStoredCurrent = FALSE` violates `HonestServerNeverRefused`: a
  completed stage holding rejected current artifacts would refuse the honest
  server forever, the bricked-device shape `NoBrickedDevice` forbids.
- `MemoPerOperation = FALSE` violates `FreshPerOperation`: a memo that outlives
  its operation serves a directory older than the next operation's start. A
  caller's shared policy cache must not become a second such memo;
  [`sync_principal_policy_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_principal_policy_tests.rs)
  exercises per-pass caching, conditional discovery, and pin advancement.
- `EvictOnHint = FALSE` violates `NoStaleAfterHint`: a hinted advance would not
  reach later collections of an operation already in flight.
- `EvictOnCheckpoint = FALSE` violates `ReuseCoversPin`: another operation's
  newer durable pin would sit above the memoized directory, which admission
  would then refuse on every reuse. Production checks the
  organization pin and the pin of every group head the directory names; a pin
  advanced exactly to a memoized head keeps it, since the device admitted what
  the memo holds.
- `StampObservedEpoch = FALSE` violates `NoStaleAfterHint`: stamping an entry
  with the epoch current when it is stored, rather than the one observed before
  its reads (or its source's), lets a hint that arrived mid-collection go
  unnoticed by later collections.
- `CarryProducerLifetime = FALSE` violates `NoUseAfterProducerExpiry`: a value
  handed out under the consumer's lifetime alone stays usable after the
  collection that produced it expired;
  [`ApiClient.scopeRetirement.test.ts`](../../../packages/api-client/src/tests/core/ApiClient.scopeRetirement.test.ts)
  exercises scope retirement across shared request scopes.
- `PrimeRequiresAcknowledgement = FALSE` violates `PinCommitted`: priming a
  head the server never acknowledged pins the device past the honest server,
  whose own head every later collection then refuses as a rollback.
- `PrimeChecksScope = FALSE` violates `NoPrimeAfterScopeSwitch`: priming that
  binds its scope late writes progress (in production, it could pin a trust
  binding) for the replacement identity or database;
  [`auth_register_tests.rs`](../../../packages/core/crates/tearleads-engine/src/auth/tests/auth_register_tests.rs)
  and
  [`repo_principal_tests.rs`](../../../packages/core/crates/tearleads-sqlite/src/repo_principal_tests.rs)
  cover registration bootstrap priming and scoped durable checkpoint writes.
- `UnchangedNamesHeld = FALSE` violates `FreshPerOperation`: reusing the held
  prefix on any `unchanged` reply, whatever head it names, accepts a head older
  than the server head when the operation began, so a revocation committed
  before it goes unnoticed. `NoRollback` still holds, because admission's pin
  recheck (`AbortCollect`) refuses a held head below the durable pin.
- `ResumeRequiresVerifiedPrefix = FALSE` violates `AcceptedHeadVerified`:
  continuing incremental history verification from an unverified partial prefix
  rather than a completed, Merkle-verified format-v2 prefix leaves the advanced
  head unverified (`#3424`).

Public projection sources follow the completed-stage rule:
[`PolicyHistoryPageReadStep`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_page_step.rs)
fetches a group's history only if the verified history on the device lacks a
version that the page needs, and
[`PolicyHistoryReadStep`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_step.rs)
verifies every page that it fetches. Hints are lossy, so
`FreshPerOperation` rests on the discovery read alone; hint eviction only
shortens reuse inside an operation. The model abstracts signatures, pages, the
public/private split, the producer lease, and concurrent recovery writers; the
signed engine regressions in
[`admin_policy_history_tests.rs`](../../../packages/core/crates/tearleads-engine/src/admin/tests/admin_policy_history_tests.rs),
[`admin_policy_history_security_tests.rs`](../../../packages/core/crates/tearleads-engine/src/admin/tests/admin_policy_history_security_tests.rs),
[`sync_principal_policy_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_principal_policy_tests.rs),
and
[`step_machine_detach_policy_security_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/step_machine_detach_policy_security_tests.rs)
cover those boundaries. It does not model the server's read authorization:
dropping a confirmation read removes a refusal of evidence the device already
verified, and writes stay authorized against live server state.
