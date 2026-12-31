# Durable principal-history recovery

The Rust engine checks the signed [policy
history](../../glossary/principals.md#principal-policy-state) of a
[principal](../../glossary/principals.md#principal) from its first version on
and saves the result in local SQLite. This page says how a history is read, what
is saved, when it is used again, and what protects it.

## Reading a history

[`PolicyHistoryReadStep`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_step.rs)
reads the history of one principal. The caller names the
[organization](../../glossary/principals.md#organization), the principal, the
[head](../../glossary/sync.md#head) if it knows one, and the public keys of
[trusted](../client-sdk/trusted-user-identity.md) signers.
[`fetch_and_verify_principal_policy_history`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history.rs)
runs the same read in one call.

- A read starts at the first
  [page](../../principals/principal-history-transport.md), or continues
  incrementally from `afterVersion = prefix.version` when a cryptographically
  verified format-v2 prefix in `principal_history_prefixes` matches the local
  checkpoint and its Merkle frontier recomputes the stored root
  ([`policy_history_resume.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_resume.rs)).
  Any corrupt, incomplete, or obsolete format-v1 prefix falls back cleanly to a
  full walk from version 1 (`afterVersion = 0`). One that stops early leaves
  nothing of the history behind.
- Each page is checked before the next one is asked for: the signatures, the
  right of each signer to sign, the link to the version before, and the local
  [checkpoint](../../glossary/sync.md#checkpoint)
  ([`policy_history_walk.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_walk.rs)).
  Signers that the caller did not name are read from the server when a checked
  state names them
  ([`policy_history_signers.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_signers.rs)).
- All pages have to end at the same head, and at the one that was asked for.
- If something else moves the checkpoint during a read, the read starts again,
  at most twice.
- A read takes at most 512 pages of 32 earlier versions, so it refuses a history
  of more than 16,385 versions.

There is no offline mode. A read that the saved history cannot answer needs the
server.

## Organizations and groups

A group's history is only as good as the
[Admins](../../glossary/principals.md#organization-admins-group) state that its
signers cite, and the server must not choose that one.
[`GroupHistoryReadStep`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_directory.rs)
therefore reads the organization first, whose signed directory names the current
state of each group, then Admins, then the group. It leaves out the organization
if the saved directory already names the state that the caller knows.

Sync moves checkpoints on its own, so a head from an older directory can lie
behind the checkpoint. The history is then read up to the checkpoint, and has to
contain that head
([`policy_history_catch_up.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_catch_up.rs)).
If the newest policy of an organization names an older state of a group than
this device has verified, it is refused as a
[rollback](../../security-guarantees/boundaries.md#rollback-and-split-view).

[`PolicyHistoryPageReadStep`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_page_step.rs)
reads one page of an organization's history for display: the organization, the
signed directories of the page, Admins, and the groups that changed. It asks
only for what the device does not hold.

## What is saved

After the last page,
[`policy_history_persist.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_persist.rs)
saves everything in one transaction: the newly appended signed entries, the
delta Merkle nodes of their index, the head with the root and resumable frontier
of the index, the checkpoint, the current policy with its earlier states, any
verified organization directory payload ciphertext in
`organization_policy_directories`, and the identities of signers that were new
to the device. A checkpoint never goes back, and another state at the same
version is refused.

`principal_history_prefixes.progress` (format version 2) stores the verified
version, head hash, index root, last leaf hash, resumable Merkle frontier, and
latest external authority so later walks append only states after the verified
prefix (`PrincipalRecoveryReuse.tla`).

## Using a saved history again

Saved history is used again without a new check of its signatures:

- A read that asks for the head which is saved as current gets the saved history
  without a request
  ([`policy_history_bundle.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_bundle.rs)).
  The members, the grants, the payload and the member envelopes are compared
  with the hashes in the saved state, and that state with its own hash.
- The directory in the saved policy of an organization is used while the
  checkpoint names that policy
  ([`policy_history_directory.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_directory.rs)).
- A single entry is compared with the saved root of the index
  ([`policy_history_proof.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_proof.rs)).

Sync reads the groups that a folder or document names on its own
([`step_policy_warmup.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_policy_warmup.rs)).
It uses a saved policy only after it has checked the signatures of the whole
chain again. It reads a long history on from the states that are saved, and
checks the result as a whole too.

Once a projection has verified, sync stores the checkpoints of the policies that
it names, but [not every
policy](current-principal-consumers.md#groups-that-sync-reads). So a checkpoint
can be ahead of the saved policy. The newer policy is then read from the server.

## What protects it

The saved history has no key of its own. It is protected as the rest of the
local database is, by the [encryption of that
database](../../cipher-suites.md#at-rest-database). Whoever can write to the
open database can change it.

A [backup](../../backup-and-restore.md#what-a-restore-does-not-take-from-the-file)
carries no saved history, and a restore ignores one in the file. After a restore
the device holds none, and reads each one from the first page again. It refuses
one that contradicts its own checkpoints. If one contradicts only [what the file
says](../../backup-and-restore.md#how-far-the-server-had-got), the device follows
the server and records an incident.

A saved policy that does not match its own state counts as none. It is read from
the server again, and the verified one takes its place
([`policy_history_persist.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_persist.rs)).
The checkpoint stays, so the server cannot answer with an older policy. Damage
in the earlier states of a saved policy is not repaired automatically during
normal sync: sync refuses the chain of a history that takes more than one page,
and adds the same saved states to the next answer.

**Rebuild Sync State** clears the saved principal policies and histories
(all seven derived policy and history SQLite cache tables plus in-memory group
policies and cited directories) while keeping the checkpoints
([`principal_key_archive.rs`](../../../packages/core/crates/tearleads-client/src/repos/principals/principal_key_archive.rs),
[`sync_root_refresh_runtime.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_root_refresh_runtime.rs)),
and then reads folders and documents again so damaged cached histories verify
fresh from the first page. The
[recovery of a purged organization](../billing/billing-purge-recovery.md) also
deletes those of that organization, and keeps the checkpoints
([`remote_reset_clear.rs`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_clear.rs)).

See [HTTP acceptance evidence](../../principals/principal-history-acceptance.md)
for the cost of a long history, and [commit
outcomes](principal-policy-outcomes.md) for a change whose answer was lost.
