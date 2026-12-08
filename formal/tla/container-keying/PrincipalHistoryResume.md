# Authenticated principal-history resumption

[`PrincipalHistoryResume.tla`](./PrincipalHistoryResume.tla) checks that restoring
locally protected progress cannot invent a checked prefix, substitute its
verification scope, or forget an observed external-authority citation. A saved
prefix may be older than the live one; restoring it repeats work and must not be
confused with a monotonic application
[checkpoint](../../../docs/glossary/sync.md#checkpoint) or a completed operation.

| Model action or predicate | Production seam |
| --- | --- |
| `VerifyPage` | `PrincipalPolicyHistoryVerifierImpl.append` publishes an accepted page; page validation is covered by the page model |
| `Save` | `exportProgress` captures accepted private state before asynchronous encryption |
| `Crash` | Discarding [`PrincipalPolicyHistoryVerifierImpl`](../../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistory.ts) loses its volatile progress |
| `Restore` | [`openPrincipalHistoryProgress`](../../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryProgressProtection.ts), [`normalizeAuthenticatedPrincipalHistoryProgress`](../../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryProgress.ts), and the private constructor authenticate and restore saved state |
| `ProgressBinding` | [`ownPrincipalHistoryProgressProtection`](../../../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryProgressProtection.ts) binds the local key, verification revision, operation context, scope, checkpoint, and requested references |
| `AuthorityProgress` | Restoration preserves `latestAuthority`, including after an uncited page |

Ghost evidence records verified versions and their authorities independently of
saved progress and survives `Crash`; `Restore` cannot rewrite that evidence.
Five negative controls accept unauthenticated state, ignore the verification
binding, forget authority during save or restore, or save an unchecked version.
They must violate `NoInventedProgress`, `ProgressBinding`, or `AuthorityProgress`.

The model assumes the local protection key is private and cryptographic
verification of each page is correct. Equality of saved/offered data abstracts
unforgeable authenticated encryption; it is not a cryptographic proof. One
opaque binding abstracts all input fields and the local operation context.
Runtime tests exercise those fields and real encryption separately.

`ProgressBinding` is definitional: its negative control proves the binding
guard is present, rather than deriving a cryptographic consequence of a missing
guard. The model does not establish the sufficiency of the production binding.

Concurrent calls, byte limits, storage transactions, replay ordering, key
custody, current authorization, and HTTP deadlines remain outside this model.
In particular, it does not prove that a saved prefix is current, that a database
write persisted it, or that restoring old progress cannot repeat work. Clients
must still pin an exact final [head](../../../docs/glossary/sync.md#head) and protect
monotonic checkpoint publication; those obligations belong to the API and SDK
integration.
