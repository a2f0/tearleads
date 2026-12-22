# Security Guarantees: Invariants

Part of the [security guarantees](../security-guarantees.md).

## Invariant Summary

- Signed principal policy state is the authority for group and organization
  crypto membership.
- Unsigned group or organization membership rows are not sufficient to create
  managed-principal crypto recipients.
- Organization-scoped group management is authorized through the reserved
  `Admins` group. A direct group admin has no separate server-side management
  authority unless that user is also an organization admin.
- Organization membership is verified from the reserved `Members` group, not
  from mutable roster rows or product roles on the organization principal.
- Principal policy bundles fetched by the app are verified before caching and
  make the receiving workflow fail hard on validation failure. Transport-level
  absence remains a recoverable cache miss, but hostile policy material does
  not degrade to that availability path.
- Principal member envelopes must match the active direct signed projection.
- Group membership and access shrink rotate affected KEKs atomically; stale
  group-grant references and organization successors with stale references are
  rejected.
- Organization policies commit every current group head. Group mutations
  atomically advance group and organization policies; share, membership, and
  rotation checks reject bundles that do not match that directory.
- Signed access manifests are the authority for object grant and document-link
  state used by key derivation.
- Object writes commit to the verified access manifest hash and derived target
  hash.
- Durable full-bundle identity pins detect identity changes after first use;
  local checkpoints detect replayed or conflicting principal policy and access
  manifest heads after a client has seen newer state.
- First-contact key substitution without an independent anchor or authenticated
  `Members` chain, false bindings vouched for by trusted administrators,
  withholding, and split views without a pinned checkpoint, witness, or gossip
  peer remain outside the guarantee boundary.

## Strengthening The Boundary

Every API response and app workflow that drives encryption should require the
signed manifest, verified referenced principal policies, local checkpoint
comparison, and derived target hash before encrypting or decrypting.

Clients do not persist transparency tree heads. Split-view resistance beyond
the local monotonic checkpoints requires comparing signed tree heads through
device sync, gossip, witnesses, or an independently auditable checkpoint
stream.
