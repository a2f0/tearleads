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
| `Hint` | `applyOrganizationReadModelResponse` applies a hinted read-model change and calls its database's `PrincipalPolicyCoordinator.invalidateRecovery` |
| `AdmitPin` | `advanceKeyingCheckpointsAtomically` admits a verified head as the durable pin |
| `ProvisionPin` | [`persistRegistrationBootstrapFromExecSql`](../../../packages/client-sdk/src/workflows/registration/persistRegistrationBootstrap.ts) pins the acknowledged founding heads, checking identity currency inside its transaction |
| `SwitchScope` | the host replaces the identity or database (`isIdentityCurrent`, `Database.client`, signing fingerprint) |
| `FinishPrime` | [`createProvisionedPrincipalHistoryPrimer`](../../../packages/client-sdk/src/workflows/registration/provisionedPrincipalHistory.ts) captures the provisioning scope before any await, reads the founder's existing trust pin without writing, and passes that scope into every guarded progress write; its private batch memo is discarded |
| `Interrupt` | `savePrincipalHistoryStage` persists an incomplete page boundary |
| `StoreRejectedCurrent` | `acceptPage` saves a completed stage before [`verifyPrincipalPolicyCurrent`](../../../packages/crypto/src/keying/principalPolicyCurrent/principalPolicyCurrent.ts) checks its current artifacts |
| `BeginOperation` / `EndOperation` | a pass or workflow root mints a [`createPrincipalPolicyOperation`](../../../packages/client-sdk/src/workflows/principals/principalPolicyService.ts) token, and every `PrincipalPolicyService.createWarmer` given it shares the coordinator's batch for that token; a warmer without a token is its own operation. The batch is discarded with the token |
| `MemoUsable` | [`reusableEntry`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemo.ts) checks the hint epoch and producer lease before and after [`directoryMemoValidity`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemoValidity.ts) pin coverage; [`resolveReferencedPrincipalPolicy`](../../../packages/client-sdk/src/data/keyingProjectionVerification/principalPolicy/resolvedPrincipalPolicy.ts) always resolves through the warmer, so this is the only reuse of scoped evidence |
| `BeginReuse` | [`memoPrincipalRecovery`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemo.ts) rechecks [`entryLive`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemo.ts) synchronously and hands out the value with the consumer's and producer's lifetime |
| `ExpireProducer` | the producing call's `stillCurrent` (lease or caller lifetime) ends |
| `FinishReuse` / `CancelDerive` | `resolveReferencedPrincipalPolicy` registers the composite lifetime with [`observeProjectionLifetime`](../../../packages/client-sdk/src/data/keyingProjectionVerification/projectionLifetimes.ts), so [`commitProjectionCheckpoints`](../../../packages/client-sdk/src/data/keyingProjectionVerification/checkpoints/checkpointContext.ts) cancels a use whose producer expired |
| `BeginCollect` | `memoPrincipalRecovery` observes the epoch before [`recoverPolicyDirectory`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryDirectory.ts) runs [`discoverDirectoryHead`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryDirectory.ts) |
| `ConditionalDiscovery` / `UnchangedNamesHeld` | [`discoverConditionally`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryDirectory.ts) sends the held verified prefix head ([`loadHeldDirectoryHead`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryDirectory.ts)) as `ifHead` and reuses it only when an `unchanged` reply's head passes [`principalHeadMatchesReference`](../../../packages/client-sdk/src/data/principalContracts/organizationAuthorityDescriptor.ts); any other reply reads the first page unconditionally |
| `BeginDerive` | [`readMemoizedDirectory`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemo.ts) and [`readMemoizedAdmins`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemo.ts) derive a citation from a reused entry and pass its epoch as `sourceEpoch` |
| `FinishCollect` | [`readRecoveryPages`](../../../packages/client-sdk/src/workflows/principals/historyRecovery/recoverPrincipalPolicyHistory.ts) skips the read for a completed stage of the pinned head; [`StoredPrincipalCurrentRejectedError`](../../../packages/client-sdk/src/workflows/principals/historyRecovery/recoverPrincipalPolicyHistory.ts) discards the stage and replays online; the entry is stored with the observed epoch |
| `AbortCollect` | [`PrincipalHistoryRecoveryRaceError`](../../../packages/client-sdk/src/workflows/principals/historyRecovery/principalHistoryRecoveryTypes.ts) when the durable pin changes during recovery |
| `FreshPerOperation` | the discovery read in `discoverDirectoryHead` runs once per operation, conditional or bare |
| `NoStaleAfterHint` | `PrincipalPolicyCoordinator.recoveryEpoch` changes after a hint, so a collection that begins later rediscovers |
| `NoRollback` | the checkpoint reload in [`finishRecovery`](../../../packages/client-sdk/src/workflows/principals/historyRecovery/recoverPrincipalPolicyHistory.ts) and admission's pin checks in `commitProjectionCheckpoints` |
| `ReuseCoversPin` | `directoryMemoValidity` reloads every named head's durable pin in one read through `loadPrincipalPolicyCheckpoints` and compares them in head order |
| `NoUseAfterProducerExpiry` | [`createPrincipalRecoveryReader`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemo.ts) collects every handed-out lifetime into the scoped recovery's `stillCurrent` |
| `PinCommitted` | provisioning pins and primes only after [`provisioningAcknowledgedAccessHeads`](../../../packages/client-sdk/src/workflows/registration/provisioningAcknowledgement.ts) accepts the response |
| `NoPrimeAfterScopeSwitch` | `savePrincipalHistoryStage` and prefix publication run `guardedTransaction` with the scope-bound `stillCurrent` |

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
Eleven negative controls in
[`scripts/protocol/protocolHistoryNegativeControls.ts`](../../../scripts/protocol/protocolHistoryNegativeControls.ts)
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
  caller's shared policy cache must not become a second such memo:
  [`principalRecoveryOperation.test.ts`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryOperation.test.ts)
  shares one cache across two operations, across a hint, and past a named group
  pin.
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
  [`principalRecoveryMemoHintRace.test.ts`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemoHintRace.test.ts)
  reproduces this race.
- `CarryProducerLifetime = FALSE` violates `NoUseAfterProducerExpiry`: a value
  handed out under the consumer's lifetime alone stays usable after the
  collection that produced it expired.
  [`principalRecoveryOperation.test.ts`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryOperation.test.ts)
  and
  [`principalRecoveryMemo.test.ts`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemo.test.ts)
  expire the producer after hand-out and before the consumer's use.
- `PrimeRequiresAcknowledgement = FALSE` violates `PinCommitted`: priming a
  head the server never acknowledged pins the device past the honest server,
  whose own head every later collection then refuses as a rollback.
- `PrimeChecksScope = FALSE` violates `NoPrimeAfterScopeSwitch`: priming that
  binds its scope late writes progress (in production, it could pin a trust
  binding) for the replacement identity or database.
  [`provisionedPrincipalHistoryScope.test.ts`](../../../packages/client-sdk/src/workflows/registration/provisionedPrincipalHistoryScope.test.ts)
  switches both before and during priming and requires no durable row in either
  database.
- `UnchangedNamesHeld = FALSE` violates `FreshPerOperation`: reusing the held
  prefix on any `unchanged` reply, whatever head it names, accepts a head older
  than the server head when the operation began, so a revocation committed
  before it goes unnoticed. `NoRollback` still holds, because admission's pin
  recheck (`AbortCollect`) refuses a held head below the durable pin.

Public projection sources follow the completed-stage rule:
[`readPublicPages`](../../../packages/client-sdk/src/workflows/principals/publicHistory/recoverPublicPrincipalHistory.ts)
skips its pinned read once progress is complete, and every read that does occur
checks the returned head artifacts against the private root. Hints are lossy, so
`FreshPerOperation` rests on the discovery read alone; hint eviction only
shortens reuse inside an operation. The model abstracts signatures, pages, the
public/private split, the producer lease, and concurrent recovery writers; the
signed SDK regressions in
[`principalHistoryRecovery.test.ts`](../../../packages/client-sdk/src/workflows/principals/historyRecovery/principalHistoryRecovery.test.ts),
[`principalRecoveryMemo.test.ts`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemo.test.ts),
[`principalRecoveryOperation.test.ts`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryOperation.test.ts),
[`principalRecoveryMemoHintRace.test.ts`](../../../packages/client-sdk/src/workflows/principals/recoveryOperation/principalRecoveryMemoHintRace.test.ts)
and
[`runtimeProjectionPolicyRecovery.test.ts`](../../../packages/client-sdk/src/workflows/principals/runtimeProjectionPolicyRecovery.test.ts)
cover those boundaries. It does not model the server's read authorization:
dropping a confirmation read removes a refusal of evidence the device already
verified, and writes stay authorized against live server state.
